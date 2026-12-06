import importlib.util
import pathlib
import struct
import unittest

spec=importlib.util.spec_from_file_location("probe",pathlib.Path(__file__).with_name("sl2-vosk-probe.py"))
p=importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)

class EvidenceTest(unittest.TestCase):
    def test_edit_distance(self):
        self.assertEqual(p.distance(["a","b"],["a","c","b"]),1)
        self.assertEqual(p.distance(["a"],[]),1)
    def test_repeat_separate_regions(self):
        words=[dict(token=t,start=s,end=s+.4,confidence=.8) for t,s in [("a",23),("b",24),("a",28),("b",29)]]
        e=p.phrase_evidence(words,["a","b"],23,27)
        self.assertEqual(e["inside"]["exact"],1)
        self.assertEqual(e["after"]["exact"],1)
        self.assertEqual(e["before"]["exact"],0)
    def test_crossing(self):
        self.assertEqual(p.region(22.9,24,23,27),"crossing")
        self.assertEqual(p.region(23,27,23,27),"inside")
    def test_empty_decode(self):
        self.assertIsNone(p.phrase_evidence([],["a"],23,27)["inside"]["minEdits"])
    def test_pcm(self):
        b=struct.pack("<3f",-.5,0,.5)
        out,rms,gain=p.pcm16(b,False)
        self.assertEqual(struct.unpack("<3h",out),(-16384,0,16384))
        self.assertEqual(gain,1)
        with self.assertRaises(ValueError):
            p.pcm16(struct.pack("<f",float("nan")),False)
    def test_normalization(self):
        self.assertEqual(p.tokens("Ёлка, ЕЛКА 123"),["ёлка","елка","123"])
    def test_lexical_difference(self):
        c=dict(from_=69,to=73,n=2,left="a b",right="a c")
        c["from"]=c.pop("from_")
        words=[dict(token="c",start=70,end=70.5,confidence=.9)]
        d=p.compare(words,["a","c"],c)["differences"][0]
        self.assertEqual(d["index"],1)
        self.assertEqual(d["rightReferenceCount"],1)
        self.assertEqual(d["rightOccurrences"][0]["region"],"inside")

if __name__ == "__main__":
    unittest.main()
