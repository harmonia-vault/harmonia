// 设备详情页的“临时解锁”摘要卡片，以及点入后的二级“临时解锁”管理页（设计文档 20.4）。
import 'package:flutter/material.dart';

import '../app/controller.dart';
import '../core/models.dart';
import '../core/vault.dart';
import 'glass.dart';
import 'list_row.dart';
import 'theme.dart';
import 'widgets.dart';
import 'workspace_scope.dart';

/// 设备详情里的紧凑摘要卡片：只显示条数、去重变量数和“全部锁定”按钮，点击进入二级“临时解锁”页。
class TempUnlocksCard extends StatefulWidget {
  const TempUnlocksCard({super.key, required this.c, required this.device});
  final AppController c;
  final DeviceInfo device;
  @override
  State<TempUnlocksCard> createState() => _TempUnlocksCardState();
}

class _TempUnlocksCardState extends State<TempUnlocksCard> {
  List<AuthorizationInfo>? _list;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(TempUnlocksCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.device.id != widget.device.id) _load();
  }

  Future<void> _load() async {
    try {
      final list = await widget.c.vault.authorizations(deviceId: widget.device.id);
      if (mounted) setState(() => _list = list);
    } catch (_) {
      // 离线时不显示这一节。
    }
  }

  Future<void> _lockAll() async {
    final ok = await runBusy(
      context,
      () => widget.c.guard(() => widget.c.vault.endAllAuthorizations(deviceId: widget.device.id)),
      done: '已全部锁定',
    );
    if (ok) await _load();
  }

  Future<void> _openPage() async {
    await openWorkspaceEntry(
      context,
      WorkspaceEntry(
        tab: 1,
        id: 'temp-unlocks:${widget.device.id}',
        page: (_) => TempUnlocksPage(c: widget.c, deviceId: widget.device.id),
      ),
    );
    if (mounted) await _load();
  }

  @override
  Widget build(BuildContext context) {
    final list = _list;
    if (list == null || list.isEmpty) return const SizedBox.shrink();
    final uniqueVars = {
      for (final a in list)
        for (final it in a.items) '${it.vaultId}\x00${it.name}',
    }.length;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const SectionTitle('临时解锁'),
        Card(
          child: ListTile(
            contentPadding: listRowPadding.copyWith(top: Space.xs, bottom: Space.xs),
            title: Text('${list.length} 条记录 · $uniqueVars 个变量'),
            subtitle: const Text('点按查看详情或按变量库锁定'),
            onTap: _openPage,
            trailing: ListRowActions(
              children: [
                TextButton(
                  style: TextButton.styleFrom(
                    minimumSize: const Size(48, 40),
                    padding: const EdgeInsets.symmetric(horizontal: Space.sm),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  onPressed: _lockAll,
                  child: const Text('全部锁定'),
                ),
                const ListRowChevron(),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

/// 二级页面：按变量库分组展示某台电脑正在生效的临时解锁，支持按条、按库或全部锁定。
class TempUnlocksPage extends StatefulWidget {
  const TempUnlocksPage({super.key, required this.c, required this.deviceId});
  final AppController c;
  final String deviceId;
  @override
  State<TempUnlocksPage> createState() => _TempUnlocksPageState();
}

class _TempUnlocksPageState extends State<TempUnlocksPage> {
  List<AuthorizationInfo>? _list;
  String? _error;
  final _expanded = <String>{};

  AppController get c => widget.c;
  DeviceInfo? get _device => c.vault.devices.where((d) => d.id == widget.deviceId).firstOrNull;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final list = await c.vault.authorizations(deviceId: widget.deviceId);
      if (mounted) {
        setState(() {
          _list = list;
          _error = null;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _error = errorText(e));
    }
  }

  Future<void> _lockOne(String id) async {
    final ok = await runBusy(context, () => c.guard(() => c.vault.endAuthorization(id)), done: '已锁定');
    if (ok) await _load();
  }

  Future<void> _lockVault(String vaultId) async {
    final ok = await runBusy(
      context,
      () => c.guard(() => c.vault.endAllAuthorizations(deviceId: widget.deviceId, vaultId: vaultId)),
      done: '已锁定此库',
    );
    if (ok) await _load();
  }

  Future<void> _lockAll() async {
    final ok = await runBusy(
      context,
      () => c.guard(() => c.vault.endAllAuthorizations(deviceId: widget.deviceId)),
      done: '已全部锁定',
    );
    if (ok) await _load();
  }

  /// 按变量库 ID 分组，每组包含该库下每条记录的变量名列表。
  Map<String, List<({AuthorizationInfo auth, List<String> names})>> _grouped(List<AuthorizationInfo> list) {
    final map = <String, List<({AuthorizationInfo auth, List<String> names})>>{};
    for (final a in list) {
      final byVault = <String, List<String>>{};
      for (final it in a.items) {
        (byVault[it.vaultId] ??= []).add(it.name);
      }
      for (final e in byVault.entries) {
        (map[e.key] ??= []).add((auth: a, names: e.value));
      }
    }
    return map;
  }

  String _summaryNames(List<String> names) {
    if (names.length <= 3) return names.join('、');
    return '${names.take(2).join('、')} 等 ${names.length} 个变量';
  }

  Widget _entryRow(String vaultId, AuthorizationInfo a, List<String> names) {
    final rowKey = '$vaultId\x00${a.id}';
    final open = _expanded.contains(rowKey);
    final secondary = TextStyle(color: context.palette.mute, fontSize: 13, height: 1.5);
    final scopeLabel = a.scope == scopeTerminal ? '仅单个终端' : '所有程序';
    final until = a.expiresAt == 0 ? '长期' : '到 ${formatTime(a.expiresAt)}';
    final multiVault = a.items.map((i) => i.vaultId).toSet().length > 1;
    final meta = [
      scopeLabel,
      if (a.context.isNotEmpty) a.context,
      until,
      if (multiVault) '涉及多个变量库',
    ].join(' · ');
    return InkWell(
      onTap: () => setState(() => open ? _expanded.remove(rowKey) : _expanded.add(rowKey)),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(Space.lg, Space.md, Space.sm, Space.md),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (!open)
                    Text(
                      _summaryNames(names),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontFamily: 'monospace', fontSize: 14, fontWeight: FontWeight.w600),
                    )
                  else
                    for (final n in names)
                      Text(
                        n,
                        style: const TextStyle(fontFamily: 'monospace', fontSize: 14, fontWeight: FontWeight.w600, height: 1.5),
                      ),
                  const SizedBox(height: Space.xs),
                  Text(meta, style: secondary),
                ],
              ),
            ),
            TextButton(
              style: TextButton.styleFrom(
                minimumSize: const Size(48, 40),
                padding: const EdgeInsets.symmetric(horizontal: Space.md),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              onPressed: () => _lockOne(a.id),
              child: const Text('锁定'),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final list = _list;
    final groups = list == null ? const <String, List<({AuthorizationInfo auth, List<String> names})>>{} : _grouped(list);
    final deviceName = _device?.name;
    return AppPage(
      appBar: AppBarSurface(
        title: Text(deviceName == null ? '临时解锁' : '$deviceName · 临时解锁'),
        actions: [
          if (list != null && list.isNotEmpty)
            GlassBarItem.icon(
              id: '全部锁定',
              label: '全部锁定',
              icon: const Icon(Icons.lock_outline),
              onTap: _lockAll,
            ),
        ],
      ),
      body: (context) => RefreshIndicator(
        onRefresh: _load,
        child: ListView(
          padding: pagePadding(context, const EdgeInsets.fromLTRB(Space.lg, 0, Space.lg, 96)),
          children: [
            if (_error != null) Banner2(_error!, warn: true),
            if (list == null && _error == null)
              const Padding(padding: EdgeInsets.all(Space.xl), child: Center(child: CircularProgressIndicator()))
            else if (list != null && list.isEmpty)
              const EmptyState(icon: Icons.lock_outline, title: '没有临时解锁的变量', body: '已锁定的变量在下次使用时需要重新在手机上批准。')
            else ...[
              for (final entry in groups.entries) ...[
                Padding(
                  padding: const EdgeInsets.only(top: Space.lg, bottom: Space.sm, left: Space.xs),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          c.vault.vaultName(entry.key) ?? '已删除的变量库',
                          style: Theme.of(context).textTheme.titleSmall?.copyWith(color: context.palette.mute),
                        ),
                      ),
                      TextButton(
                        style: TextButton.styleFrom(
                          minimumSize: const Size(48, 36),
                          padding: const EdgeInsets.symmetric(horizontal: Space.sm),
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        onPressed: () => _lockVault(entry.key),
                        child: const Text('锁定此库'),
                      ),
                    ],
                  ),
                ),
                Card(
                  child: Column(
                    children: [
                      for (final (i, item) in entry.value.indexed) ...[
                        if (i > 0) const Divider(indent: Space.lg, endIndent: Space.lg),
                        _entryRow(entry.key, item.auth, item.names),
                      ],
                    ],
                  ),
                ),
              ],
              const SizedBox(height: Space.md),
              Text(
                '点按条目可展开或收起全部变量名。电脑离线时，重新联网后会自动锁定。',
                style: TextStyle(color: context.palette.mute, fontSize: 13),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
