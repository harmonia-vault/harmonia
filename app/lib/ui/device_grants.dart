// 一台电脑已授权的变量库：一行一个，带激活开关和拖动排序，点一行修改这个变量库的授权，
// 末尾“添加变量库”。设备详情立即提交；扫码批准设备时只记下设置，批准时一起提交。
// 激活只是使用上的便利，不是安全边界（docs/protocol.md 第 4 节），所以开关和排序不要求验证身份。
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';

import '../app/controller.dart';
import '../core/models.dart';
import 'glass_controls.dart';
import 'grant_sheet.dart';
import 'list_row.dart';
import 'lock.dart';
import 'theme.dart';
import 'widgets.dart';

/// 还没授权给这台电脑的变量库；没有可添加的变量库时提示原因并返回空列表。
List<VaultInfo> _addable(BuildContext context, AppController c, Iterable<String> granted) {
  final all = c.vault.vaults;
  final vaults = [
    for (final v in all)
      if (!granted.contains(v.id)) v,
  ];
  if (all.isEmpty) {
    toast(context, '还没有变量库，先在“变量库”里新建一个');
  } else if (vaults.isEmpty) {
    toast(context, '所有变量库都已授权给这台电脑');
  }
  return vaults;
}

DeviceInfo? _deviceOf(AppController c, String id) => c.vault.devices.where((d) => d.id == id).firstOrNull;

/// 提交这台电脑的全部授权；先验证身份。
Future<bool> _commit(BuildContext ctx, AppController c, DeviceInfo d, List<Grant> grants, String done) async {
  if (!await confirmIdentity(ctx, '验证身份以修改“${d.name}”的权限')) return false;
  if (!ctx.mounted) return false;
  return runBusy(ctx, () => c.guard(() => c.vault.updateGrants(d, grants)), done: done);
}

/// 修改设备上一个变量库的授权，或取消对它的授权。
Future<void> editDeviceGrant(BuildContext context, AppController c, String deviceId, String vaultId) async {
  final d = _deviceOf(c, deviceId);
  final old = d?.grants.where((g) => g.vaultId == vaultId).firstOrNull;
  if (d == null || old == null) return;
  final name = c.vault.vaultInfo(vaultId).name;
  await showGrantSheet(
    context,
    vaultName: name,
    deviceName: d.name,
    initial: draftOf(old),
    onSave: (ctx, draft) => _commit(
      ctx,
      c,
      d,
      [for (final g in d.grants) g.vaultId == vaultId ? grantFrom(vaultId, draft, g) : g],
      '权限已更新',
    ),
    onRemove: (ctx) async {
      final ok = await confirmDialog(
        ctx,
        title: '取消对“$name”的授权？',
        body: '“${d.name}”将不能再使用这个变量库里的变量，下次同步时从这台电脑上移除。',
        ok: '取消授权',
        danger: true,
      );
      if (!ok || !ctx.mounted) return false;
      return _commit(ctx, c, d, [
        for (final g in d.grants)
          if (g.vaultId != vaultId) g,
      ], '已取消授权');
    },
  );
}

/// 选一个还没授权的变量库，设置后授权给这台电脑。
Future<void> addDeviceGrant(BuildContext context, AppController c, String deviceId) async {
  final d = _deviceOf(c, deviceId);
  if (d == null) return;
  final vaults = _addable(context, c, d.grants.map((g) => g.vaultId));
  if (vaults.isEmpty) return;
  final v = await pickVault(context, vaults, (id) => c.vault.variableNames(id).length);
  if (v == null || !context.mounted) return;
  await showGrantSheet(
    context,
    vaultName: v.name,
    deviceName: d.name,
    initial: newGrantDraft,
    onSave: (ctx, draft) => _commit(ctx, c, d, [...d.grants, grantFrom(v.id, draft, null)], '已授权“${v.name}”'),
  );
}

class DeviceGrants extends StatefulWidget {
  const DeviceGrants({super.key, required this.c, required this.deviceId});
  final AppController c;
  final String deviceId;
  @override
  State<DeviceGrants> createState() => _DeviceGrantsState();
}

class _DeviceGrantsState extends State<DeviceGrants> {
  /// 正在提交的激活状态和顺序；提交完成前先按它显示，失败时恢复为服务端的状态。
  List<Grant>? _pending;

  AppController get c => widget.c;
  List<Grant> get _grants => _pending ?? _deviceOf(c, widget.deviceId)?.grants ?? const [];

  Future<void> _submit(List<Grant> next) async {
    setState(() => _pending = next);
    try {
      await c.guard(() => c.vault.setActivation(widget.deviceId, next));
    } catch (e) {
      if (mounted) toast(context, errorText(e));
    } finally {
      if (mounted) setState(() => _pending = null);
    }
  }

  void _toggle(int i, bool active) {
    final next = [..._grants];
    next[i] = next[i].copyWith(active: active);
    _submit(next);
  }

  /// [to] 已按移除原位置后的列表换算好（onReorderItem 的约定）。
  void _move(int from, int to) {
    final next = [..._grants];
    next.insert(to, next.removeAt(from));
    _submit(next);
  }

  Future<void> _edit(String vaultId) async {
    await editDeviceGrant(context, c, widget.deviceId, vaultId);
    if (mounted) setState(() {});
  }

  Future<void> _add() async {
    await addDeviceGrant(context, c, widget.deviceId);
    if (mounted) setState(() {});
  }

  /// 激活的变量库中同名的变量：变量名 → 按顺序排列的变量库名，第一个生效。
  Map<String, List<String>> _conflicts() {
    final by = <String, List<String>>{};
    final now = DateTime.now().millisecondsSinceEpoch;
    for (final g in _grants) {
      if (!g.active || (g.expiresAt != 0 && g.expiresAt <= now)) continue;
      final name = c.vault.vaultName(g.vaultId);
      if (name == null) continue;
      for (final v in c.vault.variableNames(g.vaultId)) {
        by.putIfAbsent(v, () => []).add(name);
      }
    }
    return Map.fromEntries(
      by.entries.where((e) => e.value.length > 1).toList()..sort((a, b) => a.key.compareTo(b.key)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final grants = _grants;
    final p = context.palette;

    final conflicts = _conflicts();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const SectionTitle('已授权的变量库'),
        Card(
          child: Column(
            children: [
              if (grants.isNotEmpty) ...[
                ReorderableListView(
                  shrinkWrap: true,
                  physics: const NeverScrollableScrollPhysics(),
                  buildDefaultDragHandles: false,
                  onReorderItem: _move,
                  children: [
                    for (final (i, g) in grants.indexed)
                      ListTile(
                        key: ValueKey(g.vaultId),
                        contentPadding: const EdgeInsetsDirectional.fromSTEB(4, 3, 16, 3),
                        leading: ReorderableDragStartListener(
                          index: i,
                          child: const SizedBox.square(dimension: 44, child: Icon(CupertinoIcons.line_horizontal_3)),
                        ),
                        minLeadingWidth: 44,
                        horizontalTitleGap: 4,
                        title: Text(c.vault.vaultName(g.vaultId) ?? '已删除的变量库'),
                        subtitle: grantSummary(context, draftOf(g), active: g.active),
                        trailing: AppSwitch(value: g.active, onChanged: (v) => _toggle(i, v)),
                        onTap: () => _edit(g.vaultId),
                      ),
                  ],
                ),
                const Divider(),
              ],
              AddVaultRow(onTap: _add),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(Space.xs, Space.sm, Space.xs, 0),
          child: Text(
            tidy(
              grants.isEmpty
                  ? '还没有授权任何变量库。授权后，这台电脑就能按需取用其中的变量。'
                  : '点一行修改权限。开关决定这台电脑默认是否启用；拖动调整顺序，同名变量用排在前面的。',
            ),
            style: TextStyle(color: p.mute, fontSize: 13, height: 1.5),
          ),
        ),
        if (conflicts.isNotEmpty) ...[
          const SizedBox(height: Space.md),
          Banner2(
            [for (final e in conflicts.entries) '${e.key} 在“${e.value.join('”“')}”里都有，默认用“${e.value.first}”的']
                .join('\n'),
          ),
        ],
      ],
    );
  }
}

/// 扫码批准设备时选择的变量库：批准时一起提交，所以面板里只记下设置，不在这里验证身份。
class PairingGrants extends StatelessWidget {
  const PairingGrants({
    super.key,
    required this.c,
    required this.deviceName,
    required this.drafts,
    required this.onChanged,
  });
  final AppController c;
  final String deviceName;

  /// 变量库 ID → 设置，按添加顺序排列。
  final Map<String, GrantDraft> drafts;
  final VoidCallback onChanged;

  Future<void> _edit(BuildContext context, String vaultId) => showGrantSheet(
    context,
    vaultName: c.vault.vaultInfo(vaultId).name,
    deviceName: deviceName,
    initial: drafts[vaultId]!,
    onSave: (_, d) async {
      drafts[vaultId] = d;
      onChanged();
      return true;
    },
    onRemove: (_) async {
      drafts.remove(vaultId);
      onChanged();
      return true;
    },
  );

  Future<void> _add(BuildContext context) async {
    final vaults = _addable(context, c, drafts.keys);
    if (vaults.isEmpty) return;
    final v = await pickVault(context, vaults, (id) => c.vault.variableNames(id).length);
    if (v == null || !context.mounted) return;
    await showGrantSheet(
      context,
      vaultName: v.name,
      deviceName: deviceName,
      initial: newGrantDraft,
      onSave: (_, d) async {
        drafts[v.id] = d;
        onChanged();
        return true;
      },
    );
  }

  @override
  Widget build(BuildContext context) => Card(
    child: Column(
      children: [
        for (final MapEntry(key: id, value: d) in drafts.entries) ...[
          ListTile(
            contentPadding: listRowPadding,
            title: Text(c.vault.vaultName(id) ?? '已删除的变量库'),
            subtitle: grantSummary(context, d),
            trailing: const ListRowChevron(),
            onTap: () => _edit(context, id),
          ),
          const Divider(),
        ],
        AddVaultRow(onTap: () => _add(context)),
      ],
    ),
  );
}
