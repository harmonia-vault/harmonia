import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:harmonia/core/account.dart';
import 'package:harmonia/core/api.dart';
import 'package:harmonia/core/crypto.dart';
import 'package:harmonia/core/debug_account.dart';
import 'package:harmonia/core/debug_network.dart';
import 'package:harmonia/core/debug_vault.dart';
import 'package:harmonia/core/models.dart';
import 'package:harmonia/core/vault.dart';

void main() {
  late HCrypto crypto;
  late DebugVault vault;
  Map<String, String> values(DebugVault v, String id) => v.entries(id).map((k, e) => MapEntry(k, e.value));

  setUpAll(() async => crypto = await HCrypto.init());
  setUp(() => vault = DebugVault(crypto));
  tearDown(() => vault.close());

  test('变量库与变量的增改删跨次读取一致，删除变量库同时撤销设备授权', () async {
    final id = await vault.createVault('新的示例');
    await vault.setVariable(id, 'TOKEN', 'demo-only', '');
    await vault.setVariable(id, 'TOKEN', 'changed', '  用途说明  ');
    await vault.renameVault(id, '已改名');
    final device = vault.devices.last;
    await vault.updateGrants(device, [Grant(id, 'rw', 0)]);
    await vault.sync();
    expect(vault.vaultName(id), '已改名');
    expect(values(vault, id), {'TOKEN': 'changed'});
    expect(vault.entries(id)['TOKEN']!.note, '用途说明');
    expect(vault.devices.last.grants.single.vaultId, id);
    await vault.deleteVariable(id, 'TOKEN');
    expect(values(vault, id), isEmpty);
    await vault.deleteVault(id);
    expect(vault.vaults.where((v) => v.id == id), isEmpty);
    expect(vault.cache.variables.containsKey(id), isFalse);
    expect(vault.devices.last.grants, isEmpty);
  });

  test('变量库名称不允许重复（不区分大小写）', () async {
    await vault.createVault('MyVault');
    await expectLater(vault.createVault('  myvault '), throwsA(isA<VaultException>()));
  });

  test('临时解锁支持按变量库锁定和全部锁定', () async {
    expect((await vault.authorizations(deviceId: 'debug-mac')).length, 2);
    await vault.endAllAuthorizations(deviceId: 'debug-mac', vaultId: 'debug-vault-2');
    final left = await vault.authorizations(deviceId: 'debug-mac');
    expect(left.length, 1);
    expect(left.single.items.single.vaultId, 'debug-vault-3');
    await vault.endAllAuthorizations(deviceId: 'debug-mac');
    expect(await vault.authorizations(deviceId: 'debug-mac'), isEmpty);
  });

  test('解不开的变量单独列出，可以删除或重新写入，其他变量不受影响', () async {
    expect(vault.brokenVariables('debug-vault-1'), ['OLD_TOKEN']);
    expect(vault.entries('debug-vault-1').keys, containsAll(['API_KEY', 'API_URL']));
    expect(vault.entries('debug-vault-1').containsKey('OLD_TOKEN'), isFalse);
    await vault.setVariable('debug-vault-1', 'OLD_TOKEN', 'new', '重新写入');
    expect(vault.brokenVariables('debug-vault-1'), isEmpty);
    expect(vault.entries('debug-vault-1')['OLD_TOKEN']!.note, '重新写入');
    vault.reset();
    await vault.deleteVariable('debug-vault-1', 'OLD_TOKEN');
    expect(vault.brokenVariables('debug-vault-1'), isEmpty);
    expect(vault.cache.variables['debug-vault-1']!.containsKey('OLD_TOKEN'), isFalse);
  });

  test('设备管理通过 Vault 类型调用仍然只修改模拟状态', () async {
    final Vault operations = vault;
    final request = (await operations.pendingPairings()).singleWhere((p) => p.authorized);
    final qr = pairingQr(request.id, pairingFingerprint(request.id, request.signPub, request.boxPub, request.rootPub));
    expect((await operations.pairingFromQr(qr)).id, request.id);
    await operations.approvePairing(request, asManager: false, grants: [Grant('debug-vault-1', 'ro', 0)]);
    expect((await operations.pendingPairings()).where((p) => p.authorized), isEmpty);
    await operations.renameDevice(request.id, '已批准电脑');
    await operations.setSystemVars(request.id, true);
    await operations.setActivation(request.id, [Grant('debug-vault-1', 'ro', 0, active: false)]);
    final device = operations.devices.last;
    expect(device.name, '已批准电脑');
    expect(device.systemVars, isTrue);
    expect(device.grants.single.active, isFalse);
    await operations.revokeDevice(request.id);
    expect(operations.devices.where((d) => d.id == request.id), isEmpty);
  });

  test('Shell 开关只改变示例设备，离线设备保持等待且不改变变量库授权', () async {
    final Vault operations = vault;
    final device = operations.devices.singleWhere((d) => d.id == 'debug-mac');
    final grants = device.grants.map((g) => g.toJson()).toList();
    await operations.setShellEnabled(device.id, true);
    expect(device.shellEnabled, isTrue);
    expect(device.shellPending, isFalse);
    expect(device.shellError, isNull);
    expect(device.grants.map((g) => g.toJson()).toList(), grants);
    vault.offlineDevices.add(device.id);
    await operations.setShellEnabled(device.id, false);
    expect(device.shellEnabled, isFalse);
    expect(device.shellPending, isTrue);
    expect(operations.devices.singleWhere((d) => d.id == 'debug-computer').shellEnabled, isFalse);
  });

  test('离线和失败操作不改变已有数据，重置与新会话恢复样例', () async {
    final original = values(vault, 'debug-vault-1');
    vault.scenario = DebugScenario.offline;
    await expectLater(vault.setVariable('debug-vault-1', 'API_KEY', 'wrong', ''), throwsA(isA<ApiException>()));
    vault.scenario = DebugScenario.failure;
    await expectLater(vault.deleteVault('debug-vault-1'), throwsA(isA<VaultException>()));
    expect(values(vault, 'debug-vault-1'), original);
    vault.reset(scenario: DebugScenario.empty);
    expect(vault.vaults, isEmpty);
    vault.reset();
    expect(values(vault, 'debug-vault-1'), original);
    final other = DebugVault(crypto);
    addTearDown(other.close);
    await vault.deleteVault('debug-vault-1');
    expect(values(other, 'debug-vault-1'), original);
  });

  test('任意服务器地址都只产生模拟账号结果，验证码和重置产生内存变化', () async {
    final AccountService account = DebugAccount(crypto, vault);
    const server = 'https://must-not-be-contacted.example.com';
    expect((await account.instance(server)).server, 'https://debug.invalid');
    expect(await account.lookup(server, 'test@example.invalid'), isNull);
    expect((await account.register(server, 'test@example.invalid')).flow, isNotNull);
    await expectLater(
      account.verifyEmail(server, 'test@example.invalid', 'flow', 'bad'),
      throwsA(isA<VaultException>()),
    );
    final session = await account.verifyEmail(server, 'test@example.invalid', 'flow', '12345678');
    expect(session.initialized, isFalse);
    expect(session.token, isNotNull);
    final rotation = await vault.rotateRecovery(Uint8List(16));
    expect(await vault.rotationCompleted(rotation.key), isTrue);
    await account.completeAccountReset(server, session.email, 'flow', '12345678');
    expect(vault.paired, isFalse);
    expect(vault.vaults, isEmpty);
  });

  test('未模拟的请求在发送边界被拒绝', () async {
    final client = ApiClient('https://must-not-be-contacted.example.com', client: DebugNetworkClient());
    await expectLater(client.public('GET', '/'), throwsStateError);
    await expectLater(vault.api!.public('POST', '/'), throwsStateError);
  });

  test('电脑更新只修改模拟状态：开关、在线电脑稍后上报新版本、不在线时报错', () async {
    vault.cliUpdateDelay = Duration.zero;
    var changed = 0;
    vault.onSimulatedChange = () => changed++;
    DeviceInfo device(String id) => vault.devices.singleWhere((d) => d.id == id);

    await vault.setAutoUpdate('debug-computer', true);
    expect(device('debug-computer').autoUpdate, isTrue);

    final from = device('debug-computer').version;
    await vault.requestCliUpdate('debug-computer');
    await Future<void>.delayed(const Duration(milliseconds: 10));
    expect(device('debug-computer').version, debugCliLatest(from));
    expect(changed, 1);

    await expectLater(
      vault.requestCliUpdate('debug-linux'),
      throwsA(isA<ApiException>().having((e) => e.code, 'code', 'device_offline')),
    );
    vault.scenario = DebugScenario.failure;
    await expectLater(vault.setAutoUpdate('debug-computer', false), throwsA(isA<VaultException>()));
    expect(device('debug-computer').autoUpdate, isTrue);
  });
}
