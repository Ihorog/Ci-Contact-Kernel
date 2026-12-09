import importlib.util
import os
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

class NativeContactMcpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path=Path(__file__).resolve().parents[1]/'connector'/'ci_connector_server.py'
        spec=importlib.util.spec_from_file_location('native_connector_test',path)
        cls.mod=importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules,{name:types.ModuleType(name) for name in ('ci_unit','ci_unified','ci_operator_runtime')}):
            spec.loader.exec_module(cls.mod)
    def test_scope_and_missing_runtime_fail_closed(self):
        self.assertEqual(self.mod.required_scope('ci_register_native_contact'),'ci:act')
        self.assertEqual(self.mod.call_tool('ci_register_native_contact',{},None)['error'],'native_contact_unauthorized')
        import time
        info={'scope':'ci:act','client_id':'test-client','expires':int(time.time())+100,'resource':self.mod.BASE_URL}
        with patch.dict(os.environ,{'CI_NATIVE_CONTACT_ENABLED':'false'}):
            self.assertEqual(self.mod.call_tool('ci_register_native_contact',{},info)['error'],'native_contact_runtime_not_configured')
    def test_caller_cannot_supply_identity_or_transport(self):
        import time
        info={'scope':'ci:act','client_id':'test-client','expires':int(time.time())+100,'resource':self.mod.BASE_URL}
        with patch.dict(os.environ,{'CI_NATIVE_CONTACT_ENABLED':'true','CI_MAINTAINER_TOKEN':'test-only'}):
            with patch.object(self.mod,'build_opener') as opener:
                result=self.mod.call_tool('ci_register_native_contact',{'oauthClientId':'spoof'},info)
                self.assertEqual(result['error'],'invalid_native_contact_request')
                opener.assert_not_called()
