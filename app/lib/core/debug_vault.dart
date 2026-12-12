// 页面调试专用保险库：所有数据仅存在内存，不持有真实网络客户端或设备密钥。
import 'dart:async';
import 'dart:typed_data';

import 'api.dart';
import 'crypto.dart';
import 'debug_approvals.dart';
import 'debug_network.dart';
import 'debug_shell.dart';
import 'models.dart';
import 'store.dart';
import 'vault.dart';

enum DebugScenario { normal, empty, offline, failure }

const debugVaultId = 'ZGVtby12YXVsdC1pZC1zYW1w';

/// 页面调试里更新源的最新版本：带后缀的版本走测试版渠道。
String debugCliLatest(String version) => version.contains('-') ? '0.10.1-rc.1' : '0.10.0';

class DebugVault extends Vault with DebugApprovals, DebugShell {
  DebugVault(HCrypto crypto) : super(crypto, MemoryStore(), MemoryStore()) {
    api = ApiClient('https://debug.invalid', client: DebugNetworkClient());
    reset();
  }

  DebugScenario scenario = DebugScenario.normal;
  final _listening = Completer<void>();

  /// 模拟数据在后台变化（例如电脑完成更新）时通知界面刷新，由调试会话设置。
  void Function()? onSimulatedChange;

  /// 后台服务没有连上服务器的示例电脑。
  @override
  final offlineDevices = <String>{};

  /// 模拟电脑完成更新所用的时间。
  Duration cliUpdateDelay = const Duration(seconds: 3);
  final requests = <PairingRequest>[];
  final _rotations = <String>{};
  int _nextId = 0;

  LocalConfig get sampleConfig => LocalConfig(
    server: 'https://debug.invalid',
    accountId: 'debug-account',
    email: 'demo@example.invalid',
    rootPub: 'debug-root',
    deviceId: 'debug-phone',
    deviceName: '示例 iPhone',
    signSeed: '',
    boxSeed: '',
  );

  @override
  void check() {
    if (scenario == DebugScenario.offline) throw ApiException(0, 'network', '当前为模拟离线，请切换到正常场景后重试。');
    if (scenario == DebugScenario.failure) throw VaultException('模拟操作失败，请切换到正常场景后重试。');
  }

  Map<String, dynamic> _device(
    String id,
    String name,
    String platform,
    String kind,
    List<Grant> grants, {
    String version = '',
  }) => {
    'id': id,
    'name': name,
    'platform': platform,
    'kind': kind,
    'signPub': 'debug-sign',
    'boxPub': 'debug-box',
    'cert': '',
    'createdAt': 1791763200000,
    'lastSeenAt': 1791792000000,
    'version': version,
    'shellEnabled': false,
    'shellState': {'enabled': false, 'error': null},
    'grants': grants.map((g) => {...g.toJson(), 'active': g.active, 'position': g.position}).toList(),
  };

  void reset({DebugScenario scenario = DebugScenario.normal}) {
    this.scenario = scenario;
    _nextId = 10;
    _rotations.clear();
    config = sampleConfig;
    localKey = Uint8List(32);
    cache = SyncCache()..self = {'kind': 'manager'};
    cache.manager = {
      'devices': [
        _device('debug-phone', '示例 iPhone', 'ios', 'manager', [], version: '0.4.5'),
        _device('debug-android', '示例 Android 手机', 'android', 'manager', []),
        _device('debug-manager-mac', '备用管理电脑', 'darwin', 'manager', []),
        // 测试版渠道，有新版本可以更新；一个开启本机解密的变量库，一个 30 天后到期、未激活的变量库。
        _device('debug-computer', '开发电脑', 'windows', 'client', [
          Grant('debug-vault-1', 'rw', 0),
          Grant(
            'debug-vault-4',
            'ro',
            DateTime.now().add(const Duration(days: 30)).millisecondsSinceEpoch,
            localDecrypt: false,
            active: false,
            position: 1,
          ),
        ], version: '0.10.1-beta.1'),
        // 版本未知；两个变量库均需手机批准，且存在正在生效的临时解锁。
        _device('debug-mac', '个人 Mac', 'darwin', 'client', [
          Grant('debug-vault-2', 'ro', 0, localDecrypt: false),
          Grant('debug-vault-3', 'rw', 0, localDecrypt: false, position: 1),
        ]),
        // 已是最新版本，开着自动更新；后台服务不在线。
        _device('debug-linux', '构建服务器', 'linux', 'client', [Grant('debug-vault-2', 'ro', 0)], version: '0.10.0')
          ..['autoUpdate'] = true,
      ],
    };
    offlineDevices
      ..clear()
      ..add('debug-linux');
    requests.clear();
    resetApprovals();
    _notes
      ..clear()
      ..['debug-vault-1/API_KEY'] = '示例备注：只用于页面调试\n第二行说明';
    _broken
      ..clear()
      ..add('debug-vault-1/OLD_TOKEN');
    if (scenario == DebugScenario.empty) {
      cache.manager!['devices'] = <dynamic>[];
      cache.vaults = [];
      return;
    }
    cache.variables = {
      'debug-vault-1': {
        'API_KEY': CachedVariable('demo-key-not-a-secret', 1),
        'API_URL': CachedVariable('https://api.example.invalid', 1),
        // 模拟解不开的变量，用来检查“无法解密”的显示和删除。
        'OLD_TOKEN': CachedVariable('', 1),
      },
      'debug-vault-2': {
        'ANTHROPIC_API_KEY': CachedVariable('demo-anthropic-not-a-secret', 1),
        'DEEPSEEK_API_KEY': CachedVariable('demo-deepseek-not-a-secret', 1),
        'MODEL': CachedVariable('demo-model', 1),
        'OPENAI_API_KEY': CachedVariable('demo-openai-not-a-secret', 1),
      },
      // 批准写入的示例请求要删除它。
      'debug-vault-3': {
        'OLD_SERVICE_URL': CachedVariable('https://old.example.invalid', 1),
        'STRIPE_KEY': CachedVariable('demo-stripe-not-a-secret', 1),
      },
      'debug-vault-4': {'MODEL': CachedVariable('demo-backup-model', 1)},
    };
    cache.vaults = [
      for (final (id, name) in [
        ('debug-vault-1', '开发密钥'),
        ('debug-vault-2', '共享模型'),
        ('debug-vault-3', '个人服务'),
        ('debug-vault-4', '备用模型'),
        (debugVaultId, '空变量库 ID 示例'),
      ])
        VaultInfo(id, name, 1, names: variableNames(id)),
    ];
    requests.add(
      PairingRequest({
        'id': 'debug-pairing',
        'name': '待批准的电脑',
        'platform': 'linux',
        'signPub': 'debug-sign',
        'boxPub': 'debug-box',
        'rootPub': 'debug-root',
        'ip': '192.0.2.10',
        'canManage': false,
        'authorized': true,
        'expiresAt': DateTime.now().add(const Duration(hours: 1)).millisecondsSinceEpoch,
      }),
    );
    // 没有用配对码的请求：不出现在待批准列表，只能扫码或手输核对码找到。
    requests.add(
      PairingRequest({
        'id': 'debug-anonymous',
        'name': '只能扫码找到的电脑',
        'platform': 'darwin',
        'signPub': 'debug-sign-2',
        'boxPub': 'debug-box-2',
        'rootPub': 'debug-root',
        'ip': '198.51.100.20',
        'canManage': false,
        'authorized': false,
        'expiresAt': DateTime.now().add(const Duration(hours: 1)).millisecondsSinceEpoch,
      }),
    );
  }

  void close() {
    if (!_listening.isCompleted) _listening.complete();
  }

  @override
  void closeListen() => close();

  @override
  Future<void> listen(
    Future<void> Function() onChanged,
    Future<void> Function() onPairing,
    Future<void> Function() onApproval, {
    void Function()? onOpen,
  }) {
    onOpen?.call();
    return _listening.future;
  }

  @override
  Future<void> sync({bool full = false}) async => check();
  @override
  Future<bool> hasAccount() async => config != null;
  @override
  Future<bool> load() async {
    config ??= sampleConfig;
    return true;
  }

  @override
  Future<void> adopt(LocalConfig c) async {
    if (config == null) reset();
    config = c;
  }

  @override
  void lock() {
    localKey = null;
  }

  @override
  Future<void> wipe() async {
    config = null;
    cache = SyncCache();
    requests.clear();
  }

  @override
  Future<bool> logout({bool confirmLast = false}) async {
    check();
    await wipe();
    return true;
  }

  /// 合成数据不加密：变量的值直接存在缓存里，备注和“解不开”的标记另外存放。
  final _notes = <String, String>{};
  final _broken = <String>{};

  void _syncVaultNames(String vaultId) {
    final i = cache.vaults.indexWhere((v) => v.id == vaultId);
    if (i < 0) return;
    final old = cache.vaults[i];
    cache.vaults[i] = VaultInfo(old.id, old.name, old.keyVersion, names: variableNames(vaultId));
  }

  @override
  Map<String, VarEntry> entries(String vaultId) => {
    for (final e in (cache.variables[vaultId] ?? {}).entries)
      if (!_broken.contains('$vaultId/${e.key}'))
        e.key: VarEntry(e.value.value, note: _notes['$vaultId/${e.key}'] ?? ''),
  };

  @override
  List<String> brokenVariables(String vaultId) => [
    for (final n in (cache.variables[vaultId] ?? {}).keys)
      if (_broken.contains('$vaultId/$n')) n,
  ]..sort();

  @override
  Future<String> createVault(String name) async {
    check();
    checkVaultName(name);
    final id = 'debug-vault-${++_nextId}';
    cache.vaults.add(VaultInfo(id, name.trim(), 1));
    return id;
  }

  @override
  Future<void> renameVault(String id, String name) async {
    check();
    checkVaultName(name, exceptId: id);
    final i = cache.vaults.indexWhere((v) => v.id == id);
    if (i < 0) throw VaultException('变量库不存在，可能已被删除。');
    final old = cache.vaults[i];
    cache.vaults[i] = VaultInfo(old.id, name.trim(), old.keyVersion, names: old.names);
  }

  @override
  Future<void> deleteVault(String id) async {
    check();
    cache.vaults.removeWhere((v) => v.id == id);
    cache.variables.remove(id);
    for (final d in devices) {
      (d.json['grants'] as List).removeWhere((g) => g['vaultId'] == id);
    }
  }

  @override
  Future<void> setVariable(String vaultId, String name, String value, String note) async {
    check();
    if (!cache.vaults.any((v) => v.id == vaultId)) throw VaultException('变量库不存在，可能已被删除。');
    (cache.variables[vaultId] ??= {})[name] = CachedVariable(value, 1);
    _notes['$vaultId/$name'] = note.trim();
    _broken.remove('$vaultId/$name');
    _syncVaultNames(vaultId);
  }

  @override
  Future<void> deleteVariable(String vaultId, String name) async {
    check();
    cache.variables[vaultId]?.remove(name);
    _notes.remove('$vaultId/$name');
    _broken.remove('$vaultId/$name');
    _syncVaultNames(vaultId);
  }

  @override
  Future<List<PairingRequest>> pendingPairings() async {
    check();
    return [...requests];
  }

  @override
  Future<PairingCode> createPairingCode({int minutes = 10}) async {
    check();
    return PairingCode('7K3M9Q2P', DateTime.now().add(Duration(minutes: minutes)));
  }

  @override
  Future<PairingRequest> pairingFromQr(String qr) async {
    check();
    final id = parsePairingQr(qr)?.$1;
    return requests.firstWhere((p) => p.id == id, orElse: () => throw VaultException('没有找到模拟配对请求，请重置示例数据。'));
  }

  @override
  Future<PairingRequest> pairingFromCode(String code) async {
    check();
    return requests.firstWhere(
      (p) =>
          normalizeCode(pairingCode(pairingFingerprint(p.id, p.signPub, p.boxPub, p.rootPub))) == normalizeCode(code),
      orElse: () => throw VaultException('核对码不匹配，请使用调试目录中的示例核对码。'),
    );
  }

  @override
  Future<void> approvePairing(PairingRequest p, {required bool asManager, List<Grant> grants = const []}) async {
    check();
    (cache.manager!['devices'] as List).add(
      _device(p.id, p.name, p.platform, asManager ? 'manager' : 'client', grants),
    );
    requests.removeWhere((r) => r.id == p.id);
  }

  @override
  Future<void> rejectPairing(String id, {bool block = false}) async {
    check();
    requests.removeWhere((r) => r.id == id);
  }

  DeviceInfo _findDevice(String id) => devices.firstWhere((d) => d.id == id);

  @override
  Future<void> updateGrants(DeviceInfo d, List<Grant> grants) async {
    check();
    // 与服务端一致：原有授权保留激活状态和顺序，新授权排在最后。
    _findDevice(d.id).json['grants'] = [
      for (final (i, g) in grants.indexed) {...g.toJson(), 'active': g.active, 'position': i},
    ];
  }

  @override
  Future<void> renameDevice(String id, String name) async {
    check();
    _findDevice(id).json['name'] = name.trim();
  }

  @override
  Future<void> setSystemVars(String id, bool on) async {
    check();
    _findDevice(id).json['systemVars'] = on;
  }

  @override
  Future<void> setAutoUpdate(String id, bool on) async {
    check();
    _findDevice(id).json['autoUpdate'] = on;
  }

  /// 模拟电脑收到更新请求：过一会儿上报新版本，不请求更新源、不发推送。
  @override
  Future<void> requestCliUpdate(String id) async {
    check();
    if (offlineDevices.contains(id)) {
      throw ApiException(409, 'device_offline', '这台电脑的后台服务现在没有连上服务器。请确认电脑开机并联网，或在电脑上运行 harmonia update。');
    }
    final device = _findDevice(id);
    final target = debugCliLatest(device.version);
    Future<void>.delayed(cliUpdateDelay, () {
      if (!devices.any((d) => d.id == id)) return;
      device.json['version'] = target;
      onSimulatedChange?.call();
    });
  }

  @override
  Future<void> setActivation(String deviceId, List<Grant> ordered) async {
    check();
    _findDevice(deviceId).json['grants'] = [
      for (final (i, g) in ordered.indexed) {...g.toJson(), 'active': g.active, 'position': i},
    ];
  }

  @override
  Future<void> revokeDevice(String id) async {
    check();
    (cache.manager!['devices'] as List).removeWhere((d) => d['id'] == id);
  }

  @override
  Future<RotationAttempt> rotateRecovery(Uint8List newCode, {String? key}) async {
    check();
    final rotation = key ?? 'debug-rotation-${++_nextId}';
    _rotations.add(rotation);
    cache.self['rotationRequired'] = false;
    return RotationAttempt(rotation, _rotations.length);
  }

  @override
  Future<bool> rotationCompleted(String key) async => _rotations.contains(key);
}
