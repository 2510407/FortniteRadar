import unittest
import json
import tempfile
from pathlib import Path
from radar import load_manifest,diff,scan,snapshot_directory

def doc(build, rows):
    return json.dumps({"build":build,"files":[{"path":p,"size":1,"sha256":h*64} for p,h in rows]}).encode()
class TestRadar(unittest.TestCase):
    def test_added_removed_modified(self):
        a=load_manifest(doc("v1",[("weapons/a","a"),("map/b","a")]))
        b=load_manifest(doc("v2",[("weapons/a","b"),("cosmetics/new","c")]))
        got=diff(a,b)
        self.assertEqual({x["kind"] for x in got},{"added","removed","modified"})
        self.assertEqual({x["category"] for x in got},{"weapons","map","cosmetics"})
    def test_initial_and_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            state=Path(d)/"state.json"; report=Path(d)/"report.json"
            a=doc("v1",[("a","a")]);b=doc("v2",[("a","b")])
            scan(a,state,report)
            self.assertFalse(report.exists())
            scan(a,state,report)
            self.assertFalse(report.exists())
            scan(b,state,report)
            self.assertEqual(json.loads(report.read_text())["changes"][0]["kind"],"modified")
    def test_invalid_manifest_preserves_state(self):
        with self.assertRaises(ValueError):
            load_manifest(doc("v1",[]))
        with self.assertRaises(ValueError):
            load_manifest(doc("v1",[("a","a"),("a","b")]))
    def test_hash_local_files(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);(root/"foo.txt").write_bytes(b"abc")
            m=snapshot_directory(root,"local")
            self.assertEqual(m["files"][0]["sha256"],"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
if __name__=="__main__":
    unittest.main()
