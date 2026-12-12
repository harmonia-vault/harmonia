// 管理设备处理电脑发来的批准请求（docs/protocol.md 3.9，设计文档 17.4、20.4）：核对后只解开请求的变量交给电脑
// （可选同时临时解锁整个所属变量库的当前变量，不发放库钥），或者替电脑写入；以及查看和锁定临时解锁。
part of 'vault.dart';

/// 批准请求或临时解锁里的一个变量：变量库 ID 和变量名。
class ApprovalItem {
  const ApprovalItem(this.vaultId, this.name);
  final String vaultId;
  final String name;

  factory ApprovalItem.fromJson(Map<String, dynamic> j) => ApprovalItem(j['vaultId'] as String, j['name'] as String);

  Map<String, dynamic> toJson() => {'vaultId': vaultId, 'name': name};
}

/// 一个等待批准的请求。[detail] 是原文，签名和请求码都按它计算。
class ApprovalRequest {
  ApprovalRequest(this.json) : _d = (jsonDecode(json['detail'] as String) as Map).cast<String, dynamic>();
  final Map<String, dynamic> json;
  final Map<String, dynamic> _d;

  String get id => json['id'] as String;
  String get deviceId => json['deviceId'] as String;
  String get detail => json['detail'] as String;
  String get payload => json['payload'] as String? ?? '';
  String get sig => json['sig'] as String;
  int get expiresAt => json['expiresAt'] as int;

  bool get isWrite => _d['kind'] == 'write';
  String get command => _d['command'] as String? ?? '';
  String get cwd => _d['cwd'] as String? ?? '';
  String get ephPub => _d['ephPub'] as String? ?? '';
  int get createdAt => _d['createdAt'] as int? ?? 0;
  String get detailDeviceId => _d['deviceId'] as String? ?? '';
  List<ApprovalItem> get items => _list(_d['items']);
  List<ApprovalItem> get deletes => _list(_d['delete']);

  /// 请求码：电脑上显示同一个，供用户核对。
  String get code => approvalCode(detail);

  static List<ApprovalItem> _list(Object? raw) =>
      ((raw as List?) ?? []).map((i) => ApprovalItem.fromJson((i as Map).cast<String, dynamic>())).toList();
}

/// 写入请求里要写的一个变量：[plain] 中省略的字段沿用原值（协议 3.9）。
class ApprovalWrite {
  const ApprovalWrite(this.item, this.plain);
  final ApprovalItem item;
  final Map<String, dynamic> plain;
}

/// 一项正在生效的临时解锁。[expiresAt] 为 0 表示长期。
class AuthorizationInfo {
  AuthorizationInfo(this.json);
  final Map<String, dynamic> json;

  String get id => json['id'] as String;
  String get deviceId => json['deviceId'] as String;
  String get scope => json['scope'] as String;
  String get context => json['context'] as String? ?? '';
  int get expiresAt => json['expiresAt'] as int;
  int get createdAt => json['createdAt'] as int? ?? 0;
  List<ApprovalItem> get items => ApprovalRequest._list(json['items']);
}

/// 授权范围。
const scopeOnce = 'once', scopeTerminal = 'terminal', scopeAll = 'all';

/// 一次临时解锁允许的最大变量数（与服务端、CLI 一致）。
const maxApprovalItems = 200;

mixin VaultApprovals {
  HCrypto get crypto;
  ApiClient? get api;
  LocalConfig? get config;
  BoxKey? get boxKey;
  SyncCache get cache;
  List<DeviceInfo> get devices;
  SignKey _root();
  VaultInfo vaultInfo(String id);
  List<String> variableNames(String vaultId);
  Map<String, VarEntry> entries(String vaultId);
  Future<void> sync({bool full = false});
  Uint8List _vaultKey(String vaultId);
  int _keyVersion(String vaultId);

  /// 等待处理的请求（发起方还在等待），按发起先后。
  Future<List<ApprovalRequest>> pendingApprovals() async {
    final res = await api!.device('GET', '/api/v1/approvals');
    return (res['approvals'] as List).map((a) => ApprovalRequest((a as Map).cast<String, dynamic>())).toList();
  }

  /// 发起请求的设备；不在这个账号里时为 null。
  DeviceInfo? approvalDevice(ApprovalRequest a) => devices.where((d) => d.id == a.deviceId).firstOrNull;

  /// 按自己同步到的数据核对请求（协议 3.9）：设备证书和请求签名、变量库已授权给这台设备、没有到期、
  /// 没有开启本机解密、读取或删除的变量存在；写入请求还要求读写权限。有问题时返回原因，没有时返回 null。
  String? approvalProblem(ApprovalRequest a, {int? nowMs}) {
    const tampered = '服务器上的数据可能有误，请拒绝这个请求。';
    final d = approvalDevice(a);
    if (d == null || d.isManager) return '发起请求的设备不在这个账号里。$tampered';
    final root = unb64(config!.rootPub);
    if (!crypto.verify(root, deviceCertMsg(d.id, d.kind, d.signPub, d.boxPub), unb64(d.cert)) ||
        !crypto.verify(unb64(d.signPub), approvalRequestMsg(a.id, d.id, a.detail, a.payload), unb64(a.sig)) ||
        a.detailDeviceId != d.id) {
      return '请求的签名不对。$tampered';
    }
    final now = nowMs ?? DateTime.now().millisecondsSinceEpoch;
    final grants = {for (final g in d.grants) g.vaultId: g};
    final all = [...a.items, ...a.deletes];
    if (all.isEmpty) return '请求里没有变量。$tampered';
    for (final it in all) {
      final g = grants[it.vaultId];
      if (g == null || (g.expiresAt != 0 && g.expiresAt <= now)) return '请求的变量库没有授权给这台设备，或者授权已到期。$tampered';
      if (g.localDecrypt) return '请求的变量库开启了本机解密，不需要批准。$tampered';
      if (a.isWrite && g.role != 'rw') return '这台设备对请求的变量库只有只读权限。$tampered';
    }
    if (!a.isWrite) {
      for (final it in a.items) {
        if (!variableNames(it.vaultId).contains(it.name)) return '变量库里没有 ${it.name}。$tampered';
      }
    }
    for (final it in a.deletes) {
      if (!variableNames(it.vaultId).contains(it.name)) return '变量库里没有 ${it.name}。$tampered';
    }
    return null;
  }

  /// 计算读取请求若勾选“同时临时解锁整个所属变量库”会展开出的变量数与多出的数量。
  ({List<String> vaultIds, int totalCount, int extraCount}) wholeVaultUnlockPreview(ApprovalRequest a) {
    final vaultIds = <String>[];
    final requested = <String>{};
    for (final it in a.items) {
      if (!vaultIds.contains(it.vaultId)) vaultIds.add(it.vaultId);
      requested.add('${it.vaultId}\x00${it.name}');
    }
    final expanded = <String>{...requested};
    for (final vid in vaultIds) {
      for (final name in variableNames(vid)) {
        expanded.add('$vid\x00$name');
      }
    }
    return (vaultIds: vaultIds, totalCount: expanded.length, extraCount: expanded.length - requested.length);
  }

  void _check(ApprovalRequest a) {
    final p = approvalProblem(a);
    if (p != null) throw VaultException(p);
  }

  /// 批准读取请求：解开请求的变量（以及可选 [unlockVaults] 中的全部当前变量，不发放库钥），
  /// 加密给电脑的临时公钥，root 签名后提交。[expiresAt] 为 0 表示长期（[scope] 为 once 时忽略）。
  Future<void> approveRead(
    ApprovalRequest a, {
    required String scope,
    required int expiresAt,
    List<String> unlockVaults = const [],
  }) async {
    _check(a);
    if (scope == scopeOnce && unlockVaults.isNotEmpty) {
      throw VaultException('仅这一次批准不能同时解锁整个变量库。');
    }
    final reqVaults = {for (final it in a.items) it.vaultId};
    for (final vid in unlockVaults) {
      if (!reqVaults.contains(vid)) throw VaultException('整库解锁只能选择本次请求涉及的变量库。');
    }
    final ordered = <ApprovalItem>[];
    final seen = <String>{};
    void add(String vaultId, String name) {
      final k = '$vaultId\x00$name';
      if (seen.add(k)) ordered.add(ApprovalItem(vaultId, name));
    }

    for (final it in a.items) {
      add(it.vaultId, it.name);
    }
    for (final vid in unlockVaults) {
      for (final name in variableNames(vid)) {
        add(vid, name);
      }
    }
    if (ordered.length > maxApprovalItems) {
      throw VaultException('临时解锁的变量数量不能超过 $maxApprovalItems 个。');
    }
    final decrypted = <String, Map<String, VarEntry>>{};
    final values = <Map<String, dynamic>>[];
    for (final it in ordered) {
      final map = decrypted.putIfAbsent(it.vaultId, () => entries(it.vaultId));
      final e = map[it.name];
      if (e == null) throw VaultException('变量 ${it.name} 无法解密，请先在变量库里重新写入它，再让电脑重新发起。');
      values.add({
        'vaultId': it.vaultId,
        'name': it.name,
        'plain': {'value': e.value, if (e.note.isNotEmpty) 'note': e.note},
      });
    }
    final exp = scope == scopeOnce ? 0 : expiresAt;
    final plain = utf8.encode(jsonEncode({'requestId': a.id, 'scope': scope, 'expiresAt': exp, 'values': values}));
    final sealed = crypto.seal(Uint8List.fromList(plain), unb64(a.ephPub));
    final sig = crypto.sign(_root(), approvalGrantMsg(a.id, sealed));
    await api!.device(
      'POST',
      '/api/v1/approvals/${a.id}/approve',
      body: {
        'sealed': b64(sealed),
        'sig': b64(sig),
        'scope': scope,
        'expiresAt': exp,
        if (scope != scopeOnce && unlockVaults.isNotEmpty) 'unlockVaults': unlockVaults,
      },
    );
  }

  /// 解开写入请求里加密给这台手机的内容，核对请求 ID 和变量与请求一致。
  List<ApprovalWrite> approvalWrites(ApprovalRequest a) {
    const bad = '写入内容和请求不一致，服务器上的数据可能有误，请拒绝这个请求。';
    final Map<String, dynamic> content;
    try {
      final copies = ((jsonDecode(a.payload) as Map)['sealed'] as List).cast<Map>();
      final mine = copies.where((c) => c['managerId'] == config!.deviceId).firstOrNull;
      if (mine == null) throw VaultException('这个请求没有加密给这台手机，请在其他管理设备上处理，或让电脑同步后重新发起。');
      content = (jsonDecode(utf8.decode(crypto.open(boxKey!, unb64(mine['sealed'] as String)))) as Map)
          .cast<String, dynamic>();
    } on VaultException {
      rethrow;
    } catch (_) {
      throw VaultException(bad);
    }
    if (content['requestId'] != a.id) throw VaultException(bad);
    final List<ApprovalWrite> writes;
    try {
      final rawSet = content['set'];
      if (rawSet != null && rawSet is! List) throw VaultException(bad);
      writes = [
        for (final s in ((rawSet as List?) ?? const []).cast<Map>())
          ApprovalWrite(ApprovalItem.fromJson(s.cast<String, dynamic>()), (s['plain'] as Map).cast<String, dynamic>()),
      ];
    } on VaultException {
      rethrow;
    } catch (_) {
      throw VaultException(bad);
    }
    String key(ApprovalItem i) => '${i.vaultId}\n${i.name}';
    final want = a.items.map(key).toList()..sort();
    final got = writes.map((w) => key(w.item)).toList()..sort();
    if (want.join('\n\n') != got.join('\n\n')) throw VaultException(bad);
    for (final w in writes) {
      final exists = variableNames(w.item.vaultId).contains(w.item.name);
      if (!exists && w.plain['value'] is! String) throw VaultException(bad);
    }
    return writes;
  }

  /// 批准写入请求：用库钥加密后按变量库批量写入、删除，全部成功后标记已批准。修改已有变量时把新内容
  /// 合并到原来的明文上。
  Future<void> approveWrite(ApprovalRequest a) async {
    _check(a);
    final writes = approvalWrites(a);
    final byVault = <String, ({List<Map<String, String>> set, List<String> delete})>{};
    ({List<Map<String, String>> set, List<String> delete}) batch(String vaultId) =>
        byVault.putIfAbsent(vaultId, () => (set: [], delete: []));
    for (final w in writes) {
      final vaultId = w.item.vaultId;
      final name = w.item.name;
      final key = _vaultKey(vaultId);
      final kv = _keyVersion(vaultId);
      var entry = entries(vaultId)[name] ?? const VarEntry('');
      entry = entry.copyWith(
        value: w.plain['value'] as String? ?? entry.value,
        note: (w.plain['note'] as String?)?.trim() ?? entry.note,
      );
      batch(vaultId).set.add({'name': name, 'value': crypto.encryptVar(key, vaultId, kv, name, entry)});
    }
    for (final it in a.deletes) {
      batch(it.vaultId).delete.add(it.name);
    }
    // 批量写入一次最多 100 项（协议 3.1）。
    for (final e in byVault.entries) {
      var set = e.value.set, delete = e.value.delete;
      while (set.isNotEmpty || delete.isNotEmpty) {
        final n = set.length < 100 ? set.length : 100;
        final m = delete.length < 100 - n ? delete.length : 100 - n;
        await api!.device(
          'PATCH',
          '/api/v1/vaults/${e.key}/variables',
          body: {'keyVersion': '${_keyVersion(e.key)}', 'set': set.sublist(0, n), 'delete': delete.sublist(0, m)},
          headers: {'idempotency-key': crypto.newId()},
        );
        set = set.sublist(n);
        delete = delete.sublist(m);
      }
    }
    await api!.device('POST', '/api/v1/approvals/${a.id}/approve', body: {});
    await sync();
  }

  Future<void> rejectApproval(String id) async {
    await api!.device('POST', '/api/v1/approvals/$id/reject', body: {});
  }

  /// 正在生效的临时解锁；[deviceId] 不为空时只列出这台设备的。
  Future<List<AuthorizationInfo>> authorizations({String? deviceId}) async {
    final res = await api!.device('GET', '/api/v1/authorizations');
    return [
      for (final a in (res['authorizations'] as List).cast<Map>())
        if (deviceId == null || a['deviceId'] == deviceId) AuthorizationInfo(a.cast<String, dynamic>()),
    ];
  }

  Future<void> endAuthorization(String id) async {
    await api!.device('POST', '/api/v1/authorizations/$id/end', body: {});
  }

  /// 锁定某台设备的全部临时解锁；指定 [vaultId] 时只锁定该变量库。
  Future<void> endAllAuthorizations({required String deviceId, String? vaultId}) async {
    await api!.device(
      'POST',
      '/api/v1/authorizations/end-all',
      body: {'deviceId': deviceId, 'vaultId': ?vaultId},
    );
  }
}
