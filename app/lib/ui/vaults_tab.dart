// “变量库”标签页：变量实际保存的地方，打开 App 时的默认页。
import 'package:flutter/material.dart';

import '../app/controller.dart';
import 'glass.dart';
import 'list_row.dart';
import 'theme.dart';
import 'vaults.dart';
import 'widgets.dart';
import 'workspace_scope.dart';

class VaultsTab extends StatelessWidget {
  const VaultsTab({super.key, required this.c});
  final AppController c;

  @override
  Widget build(BuildContext context) {
    final vaults = c.vault.vaults;
    String subtitle(String vaultId) {
      final now = DateTime.now().millisecondsSinceEpoch;
      final devices = [
        for (final d in c.vault.devices)
          if (!d.isManager && d.grants.any((g) => g.vaultId == vaultId && (g.expiresAt == 0 || g.expiresAt > now)))
            d.name,
      ];
      final n = '${c.vault.variableNames(vaultId).length} 个变量';
      return devices.isEmpty ? '$n · 尚未授权给电脑' : '$n · 已授权 ${devices.length} 台电脑';
    }

    return AppTabPage(
      title: '变量库',
      actions: [
        GlassBarItem.icon(
          id: '新建变量库',
          label: '新建变量库',
          onTap: () => createVaultFlow(context, c),
          icon: const Icon(Icons.add),
        ),
      ],

      onRefresh: c.syncNow,
      padding: vaults.isEmpty ? EdgeInsets.zero : const EdgeInsets.fromLTRB(Space.lg, 0, Space.lg, 96),
      children: vaults.isEmpty
          ? [
              EmptyState(
                icon: Icons.inventory_2_outlined,
                title: '还没有变量库',
                body: '变量保存在变量库里，例如“OpenAI”“博客生产”。',
                action: FilledButton(onPressed: () => createVaultFlow(context, c), child: const Text('新建变量库')),
              ),
            ]
          : [
              Card(
                child: Column(
                  children: [
                    for (final (i, v) in vaults.indexed) ...[
                      if (i > 0) const Divider(),
                      ListTile(
                        contentPadding: listRowPadding.copyWith(top: Space.xs, bottom: Space.xs),
                        leading: const Icon(Icons.inventory_2_outlined),
                        title: Text(v.name, style: const TextStyle(fontWeight: FontWeight.w600)),
                        subtitle: Text(subtitle(v.id), maxLines: 1, overflow: TextOverflow.ellipsis),
                        trailing: const ListRowChevron(),
                        selected: WorkspaceScope.maybeOf(context)?.selected[0]?.id == 'vault:${v.id}',
                        onTap: () => selectWorkspaceEntry(
                          context,
                          WorkspaceEntry(
                            tab: 0,
                            id: 'vault:${v.id}',

                            page: (_) => VaultPage(c: c, vaultId: v.id),
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ],
    );
  }
}
