"""验证真实部署配置的迁移边界，保留自定义额度、身份与基础设施配置。"""
from copy import deepcopy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from cloud_config import upgrade_cloud_config


class CloudConfigTests(unittest.TestCase):
    def test_upgrade_preserves_identity_custom_traffic_and_infrastructure(self):
        config = {
            'token': 'fixture', 'turn': {'userdb': '/fixture/turn.db'},
            'relay': {'monthlyBytes': 123456},
            'limits': {'maxWebSockets': 4096, 'maxWebSocketsPerIp': 512, 'maxChannels': 2048,
                       'maxChannelsPerDevice': 64, 'maxChannelsPerCli': 32, 'maxFailedAuthPerIpMinute': 20},
            'membership': {
                'clientId': 'fixture-client', 'clientSecretEnv': 'FIXTURE_SECRET', 'paymentsEnabled': False,
                'guest': {'enabled': True, 'relayMonthlyBytes': 104857600},
                'free': {'maxDevices': 1, 'maxChannels': 1, 'relay': True, 'relayMonthlyBytes': 987654321},
                'plans': [{'id': 'fixture', 'maxDevices': 3, 'maxChannels': 2, 'relay': True, 'relayMonthlyBytes': None}],
            },
        }
        original = deepcopy(config)
        result = upgrade_cloud_config(config)
        self.assertEqual(config, original)
        self.assertEqual(result['membership']['free'], {'relayMonthlyBytes': 987654321})
        self.assertEqual(result['membership']['plans'], [{'id': 'fixture', 'relayMonthlyBytes': None}])
        self.assertNotIn('guest', result['membership'])
        self.assertEqual(result['limits'], {'maxFailedAuthPerIpMinute': 20})
        for key in ['clientId', 'clientSecretEnv', 'paymentsEnabled']:
            self.assertEqual(result['membership'][key], config['membership'][key])
        for key in ['token', 'turn', 'relay']:
            self.assertEqual(result[key], config[key])
        self.assertEqual(upgrade_cloud_config(result), result)

    def test_private_cloud_and_unknown_fields_are_not_rewritten(self):
        config = {'token': 'fixture', 'custom': {'future': True}}
        self.assertEqual(upgrade_cloud_config(config), config)
        config['membership'] = {'free': {'relayMonthlyBytes': 0, 'unknown': True}, 'plans': []}
        self.assertEqual(upgrade_cloud_config(config), config)
