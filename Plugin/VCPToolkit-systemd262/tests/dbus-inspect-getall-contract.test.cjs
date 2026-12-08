'use strict';
/**
 * tests/dbus-inspect-getall-contract.test.cjs
 * 验证 SystemdManager.inspect 合并为 Properties.GetAll（2 次总线往返）的契约：
 *  1) 单次 inspect 仅发 2 次 Properties.GetAll（0 次 Properties.Get），并计入 getDbusCallStats
 *  2) systemd 262+（ControlGroup/MainPID 在 Service）与 ≤261（在 Unit）均正确取值且 missing 为空
 *  3) 合法空值（ControlGroup === ""、MainPID === 0）不误报 missing
 *  4) Service GetAll 失败时如实记录 Service.ControlGroup（不残留 Unit.ControlGroup）且 Unit 字段不受影响
 *  5) 双接口 GetAll 均失败时返回 undefined 字段与完整 missing，不抛未捕获异常
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const W = path.resolve(__dirname, '..');
const {
  SystemdManager,
  unitObjectPath,
  UNIT_IFACE,
  SERVICE_IFACE,
  PROPS_IFACE,
  getDbusCallStats,
  resetDbusCallStats,
  setDbusCounterEnabled,
} = require(path.join(W, 'runtime', 'tasks', 'systemd-dbus.js'));

const UNIT = 'vcp-task-getall-01.service';
const CG = '/vcp.slice/vcp-task-getall-01.service';

function wrapVariants(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = { signature: 'v', value: v };
  }
  return out;
}

function makeGetAllProps({ legacy = false, unitOverrides = {}, serviceOverrides = {}, failUnit = false, failService = false } = {}) {
  const unitBase = {
    LoadState: 'loaded',
    ActiveState: 'active',
    SubState: 'running',
    InvocationID: Buffer.from('a'.repeat(32), 'hex'),
    Id: UNIT,
    ...(legacy ? { ControlGroup: CG, MainPID: 4242 } : {}),
    ...unitOverrides,
  };
  const serviceBase = {
    Result: 'success',
    ExecMainCode: 0,
    ExecMainStatus: 0,
    ExecMainStartTimestampMonotonic: 100000n,
    ExecMainExitTimestampMonotonic: 200000n,
    ...(!legacy ? { ControlGroup: CG, MainPID: 4242 } : {}),
    ...serviceOverrides,
  };

  const calls = { getAll: [], get: [] };
  const props = {
    calls,
    async GetAll(iface) {
      calls.getAll.push(iface);
      if (iface === UNIT_IFACE) {
        if (failUnit) throw new Error('Unit GetAll failed');
        return wrapVariants(unitBase);
      }
      if (iface === SERVICE_IFACE) {
        if (failService) throw new Error('Service GetAll failed');
        return wrapVariants(serviceBase);
      }
      throw new Error(`Unexpected iface ${iface}`);
    },
    async Get(iface, name) {
      calls.get.push(`${iface}.${name}`);
      throw new Error('Get should not be called when GetAll is available');
    },
  };
  return props;
}

function makeManager(props) {
  return new SystemdManager({
    bus: {},
    obj: { path: unitObjectPath(UNIT), getInterface: () => props },
    mgr: {},
    props,
    timeoutMs: 1000,
  });
}

test('GetAll-01: systemd 262+ 合并为 2 次 Properties.GetAll 且零 Properties.Get', async () => {
  const props = makeGetAllProps({ legacy: false });
  resetDbusCallStats();
  setDbusCounterEnabled(true);
  try {
    const snap = await makeManager(props).inspect({ unit: UNIT });
    const stats = getDbusCallStats();

    assert.deepEqual(props.calls.get, [], '存在 GetAll 时不应再调用 Properties.Get');
    assert.deepEqual(props.calls.getAll, [UNIT_IFACE, SERVICE_IFACE]);
    assert.equal(stats.total, 2);
    assert.equal(stats.byMethod.GetAll, 2);
    assert.equal(stats.byInterface[PROPS_IFACE], 2);

    assert.equal(snap.unit, UNIT);
    assert.equal(snap.loadState, 'loaded');
    assert.equal(snap.activeState, 'active');
    assert.equal(snap.subState, 'running');
    assert.ok(Buffer.isBuffer(snap.invocationId));
    assert.equal(snap.controlGroup, CG);
    assert.equal(snap.mainPID, 4242);
    assert.equal(snap.id, UNIT);
    assert.equal(snap.result, 'success');
    assert.equal(snap.execMainCode, 0);
    assert.equal(snap.execMainStatus, 0);
    assert.equal(snap.execMainStartTimestampMonotonic, 100000);
    assert.equal(snap.execMainExitTimestampMonotonic, 200000);
    assert.deepEqual(snap.missing, []);
  } finally {
    setDbusCounterEnabled(false);
    resetDbusCallStats();
  }
});

test('GetAll-02: systemd ≤261（ControlGroup/MainPID 在 Unit）兼容读取且无 missing', async () => {
  const props = makeGetAllProps({ legacy: true });
  const snap = await makeManager(props).inspect({ unit: UNIT });
  assert.equal(snap.controlGroup, CG);
  assert.equal(snap.mainPID, 4242);
  assert.deepEqual(snap.missing, []);
});

test('GetAll-03: 属性本身为空串或 0 时不误报 missing', async () => {
  const props = makeGetAllProps({
    legacy: false,
    serviceOverrides: { ControlGroup: '', MainPID: 0 },
  });
  const snap = await makeManager(props).inspect({ unit: UNIT });
  assert.equal(snap.controlGroup, '');
  assert.equal(snap.mainPID, 0);
  assert.deepEqual(snap.missing, []);
});

test('GetAll-04: Service GetAll 失败时保留 Unit 字段，missing 仅记 Service.ControlGroup', async () => {
  const props = makeGetAllProps({ legacy: false, failService: true });
  const snap = await makeManager(props).inspect({ unit: UNIT });

  assert.equal(snap.loadState, 'loaded');
  assert.equal(snap.activeState, 'active');
  assert.equal(snap.controlGroup, undefined);
  assert.equal(snap.mainPID, undefined);
  assert.ok(snap.missing.includes(`${SERVICE_IFACE}.ControlGroup`));
  assert.ok(snap.missing.includes(`${SERVICE_IFACE}.MainPID`));
  assert.ok(!snap.missing.includes(`${UNIT_IFACE}.ControlGroup`));
  assert.ok(!snap.missing.includes(`${UNIT_IFACE}.MainPID`));
});

test('GetAll-05: 双接口 GetAll 均失败时不抛未捕获异常，如实列出 missing', async () => {
  const props = makeGetAllProps({ legacy: false, failUnit: true, failService: true });
  const snap = await makeManager(props).inspect({ unit: UNIT });

  assert.equal(snap.loadState, undefined);
  assert.equal(snap.controlGroup, undefined);
  assert.ok(snap.missing.includes(`${UNIT_IFACE}.LoadState`));
  assert.ok(snap.missing.includes(`${SERVICE_IFACE}.ControlGroup`));
  assert.ok(snap.missing.includes(`${SERVICE_IFACE}.Result`));
  assert.ok(!snap.missing.includes(`${UNIT_IFACE}.ControlGroup`));
});