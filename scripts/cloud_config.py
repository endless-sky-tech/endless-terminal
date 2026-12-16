"""Cloud 0.2.2 配置迁移；仅移除已取消的额度与并发限制。"""
from copy import deepcopy


def upgrade_cloud_config(config):
    updated = deepcopy(config)
    membership = updated.get('membership')
    if membership:
        membership.pop('guest', None)
        for entitlement in [membership.get('free', {}), *membership.get('plans', [])]:
            for key in ['maxDevices', 'maxChannels', 'relay']:
                entitlement.pop(key, None)
    for key in ['maxWebSockets', 'maxWebSocketsPerIp', 'maxChannels', 'maxChannelsPerDevice', 'maxChannelsPerCli']:
        updated.get('limits', {}).pop(key, None)
    return updated
