'use strict';
/**
 * tests/systemd262-dbus-iface.test.cjs — systemd 262+ D-Bus 接口迁移兼容回归。
 *
 * 背景（2026-12-05 实机定谳）：systemd 262 起 `ControlGroup` / `MainPID` 已从
 * `org.freedesktop.systemd1.Unit` 接口移除，改挂 `org.freedesktop.systemd1.Service`。
 * 旧实现把二者登记在 unitProps（只读 UNIT_IFACE），在 262 上必然落进 `missing`，
 * 导致两处功能静默失效：
 *   ① cpuMs 活性心跳永远读不到 cgroup（观察项）；
 *   ② cgroupStillPopulated 恒返回 null —— B-5「cgroup 未回收不得宣称 cancelled」
 *      护栏被静默绕过（红线级缺陷）。
 * 修复：inspect 对这两个属性先试 Unit（老版本零额外请求），失败再回退 Service，
 * 并清掉 Unit 侧的 missing 误报。本文件锁定该行为。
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
} = require(path.join(W, 'runtime', 'tasks', 'systemd-dbus.js'));

const UNIT = 'vcp-task-abc123.service';
const CG = '/vcp.slice/vcp-task-abc123.service';

/** 造一个假 Properties 接口：按接口归属决定哪些属性存在（模拟不同 systemd 版本）。 */
function makeProps({ legacy = false } = {}) {
  const unitVals = {
    LoadState: 'loaded', ActiveState: 'active', SubState: 'running',
    InvocationID: 'a'.repeat(32), Id: UNIT,
  };
  const serviceVals = {
    Result: 'success', ExecMainCode: 0, ExecMainStatus: 0,
    ExecMainStartTimestampMonotonic: 1, ExecMainExitTimestampMonotonic: 0,
  };
  // legacy（≤261）：两个属性在 Unit 接口
  // modern（262+）：两个属性在 Service 接口
  if (legacy) {
    unitVals.ControlGroup = CG;
    unitVals.MainPID = 4242;
  } else {
    serviceVals.ControlGroup = CG;
    serviceVals.MainPID = 4242;
  }
  return {
    async Get(iface, name) {
      const table = iface === UNIT_IFACE ? unitVals : serviceVals;
      if (!(name in table)) {
        throw new Error(`Unknown interface ${iface} or property ${name}.`);
      }
      return { value: table[name] };
    },
  };
}

function makeManager(opts) {
  const props = makeProps(opts);
  return new SystemdManager({
    bus: {},
    // 同路径 ⇒ 不触发 getProxyObject；getInterface 是 inspect 读取属性的真实入口
    obj: { path: unitObjectPath(UNIT), getInterface: () => props },
    mgr: {},
    props,
    timeoutMs: 1000,
  });
}

test('systemd 262+：ControlGroup/MainPID 迁至 Service 接口，inspect 回退读取且 missing 为空', async () => {
  const snap = await makeManager({ legacy: false }).inspect({ unit: UNIT });
  assert.equal(snap.controlGroup, CG, 'ControlGroup 必须回退 Service 接口读到');
  assert.equal(snap.mainPID, 4242, 'MainPID 必须回退 Service 接口读到');
  assert.deepEqual(snap.missing, [], 'Unit 侧 UnknownProperty 不应残留为 missing 误报');
});

test('systemd ≤261 兼容：ControlGroup/MainPID 仍在 Unit 接口，读取不受影响', async () => {
  const snap = await makeManager({ legacy: true }).inspect({ unit: UNIT });
  assert.equal(snap.controlGroup, CG);
  assert.equal(snap.mainPID, 4242);
  assert.deepEqual(snap.missing, [], '老版本走 Unit 首试即命中，无 missing');
});

test('两接口均无 ControlGroup 时如实记入 missing（不伪造证据）', async () => {
  const deadProps = { async Get() { throw new Error('Unknown'); } };
  const mgr = new SystemdManager({
    bus: {},
    obj: { path: unitObjectPath(UNIT), getInterface: () => deadProps },
    mgr: {},
    props: deadProps,
    timeoutMs: 1000,
  });
  const snap = await mgr.inspect({ unit: UNIT });
  assert.equal(snap.controlGroup, undefined, '不得凭空捏造 controlGroup');
  assert.ok(
    snap.missing.includes(`${SERVICE_IFACE}.ControlGroup`),
    '回退后的 Service 失败必须如实记录（Unit 侧误报已被清除）',
  );
  assert.ok(
    !snap.missing.includes(`${UNIT_IFACE}.ControlGroup`),
    'Unit 侧误报应被 splice 清除，避免误导排障',
  );
});