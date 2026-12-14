import hashlib
import tempfile
import unittest
from pathlib import Path
from copy import deepcopy
from attachment_queue import AttachmentQueue, queue_one
from message_enrichment import parse_app_message

G="A"*43
M="B"*43
PDF=b"%PDF-1.4\nSynthetic only"
SOURCE={"group":G,"message":M,"sent":1797000000,"root":"/unused","name":"synthetic.pdf",
        "md5":hashlib.md5(PDF,usedforsecurity=False).hexdigest()}
class QueueTests(unittest.TestCase):
    def test_sha_hint_is_internal_and_requires_unambiguous_task(self):
        record={"candidateKey":"a","chatKey":G,"scopeStatus":"in_scope","attachments":[{"_relaySource":SOURCE,"name":"synthetic.pdf"}]}
        self.assertEqual(queue_one([deepcopy(record)],{},G),[])
        jobs=queue_one([record],{"a":("project","task")},G)
        self.assertEqual(jobs[0]["task"],"task")
        self.assertNotIn("_relaySource",record["attachments"][0])
    def test_queue_dedups_retries_and_never_removes_source(self):
        with tempfile.TemporaryDirectory() as td:
            folder=Path(td); path=folder/"original.pdf";path.write_bytes(PDF)
            spins=[]
            def transport(*args,**kwargs):
                self.assertEqual(kwargs["expected_md5"],SOURCE["md5"])
                spins.append(True)
                return {"status":"retry" if len(spins)==1 else "accepted"}
            now=[1797000000]
            q=AttachmentQueue(folder/"queue.json",seal=lambda x:x.hex(),unseal=bytes.fromhex,
                              resolve=lambda *_:path,send=transport,clock=lambda:now[0])
            job={**SOURCE,"project":"project","task":"task"}
            q.run([job,job],G,"sample")
            self.assertEqual(len(spins),1)
            q.run([job],G,"sample"); self.assertEqual(len(spins),1)
            now[0]+=901
            q.run([job],G,"sample");q.run([job],G,"sample")
            self.assertEqual(len(spins),2)
            self.assertEqual(path.read_bytes(),PDF)
    def test_rollback_disabled_drops_new_enqueues_and_sends_at_most_one(self):
        with tempfile.TemporaryDirectory() as td:
            home=Path(td); f=home/"test.pdf"; f.write_bytes(PDF)
            calls=[]
            q=AttachmentQueue(home/"queue.json",seal=lambda x:x.hex(),unseal=bytes.fromhex,
                              resolve=lambda *_:f,send=lambda *a,**k:(calls.append(True) or {"status":"disabled"}))
            q.run([{**SOURCE,"project":"project","task":"1"}],G,"secret")
            self.assertEqual(len(calls),1)
            self.assertFalse((home/"queue.json").exists())
    def test_metadata_md5_only_for_explicit_opt_in(self):
        x="<msg><appmsg><title>a.pdf</title><type>6</type><appattach><fileext>pdf</fileext><filemd5>"+SOURCE["md5"]+"</filemd5></appattach></appmsg></msg>"
        self.assertNotIn("_relayMd5",parse_app_message(x,49,1797000000))
        self.assertEqual(parse_app_message(x,49,1797000000,relay_metadata=True)["_relayMd5"],SOURCE["md5"])
        spaced=parse_app_message(x.replace("<title>a.pdf","<title>a  b.pdf"),49,1797000000,relay_metadata=True)
        self.assertEqual(spaced["_relayFilename"],"a  b.pdf")
    def test_file_arriving_later_is_retried_and_queue_keeps_no_plaintext_path(self):
        with tempfile.TemporaryDirectory() as td:
            home=Path(td); f=home/"test.pdf"; clock=[1797000000]; calls=[]
            q=AttachmentQueue(home/"q.json",seal=lambda x:x.hex(),unseal=bytes.fromhex,clock=lambda:clock[0],
                              resolve=lambda *_:f if f.is_file() else None,
                              send=lambda *a,**k:(calls.append(True) or {"status":"accepted"}))
            self.assertEqual(q.run([{**SOURCE,"project":"p","task":"t"}],G,"secret"),{"pending":1})
            self.assertNotIn("synthetic.pdf",(home/"q.json").read_text())
            self.assertEqual(calls,[])
            f.write_bytes(PDF); clock[0]+=901
            self.assertEqual(q.run([],G,"secret"),{"pending":0})
            self.assertEqual(calls,[True])

    def test_downloaded_pdf_is_picked_by_hash_across_months(self):
        from datetime import datetime
        with tempfile.TemporaryDirectory() as td:
            home=Path(td)
            db=home/"db_storage"; db.mkdir()
            earlier=home/"msg"/"file"/"2026-12"
            later=home/"msg"/"file"/"2027-01"
            earlier.mkdir(parents=True); later.mkdir()
            name="课程  实验.pdf"
            wrong=earlier/name; wrong.write_bytes(b"%PDF-1.4 wrong file")
            clock=[1797000000]; calls=[]
            ts=int(datetime(2026,12,31,14).timestamp())
            job={**SOURCE,"sent":ts,"root":str(db),"name":name,"project":"p","task":"t"}
            q=AttachmentQueue(home/"q.json",seal=bytes.hex,unseal=bytes.fromhex,
                              send=lambda path,*a,**kw:(calls.append(path) or {"status":"accepted"}),
                              clock=lambda:clock[0])
            self.assertEqual(q.run([job],G,"synthetic"),{"pending":1})
            self.assertEqual(calls,[])
            right=later/name; right.write_bytes(PDF)
            clock[0]+=901
            self.assertEqual(q.run([],G,"synthetic"),{"pending":0})
            self.assertEqual(calls,[right])
            self.assertTrue(wrong.exists())
            self.assertEqual(right.read_bytes(),PDF)

    def test_downloader_resolver_does_not_follow_month_directory_symlink(self):
        from datetime import datetime
        with tempfile.TemporaryDirectory() as td:
            home=Path(td); db=home/"db_storage"; db.mkdir()
            base=home/"msg"/"file"; base.mkdir(parents=True)
            outside=home/"outside"; outside.mkdir()
            (outside/SOURCE["name"]).write_bytes(PDF)
            try:
                (base/"2026-12").symlink_to(outside,target_is_directory=True)
            except (OSError,NotImplementedError):
                self.skipTest("symlinks unavailable")
            job={**SOURCE,"sent":int(datetime(2026,12,13,14).timestamp()),"root":str(db),"project":"p","task":"t"}
            q=AttachmentQueue(home/"q.json",seal=bytes.hex,unseal=bytes.fromhex,
                              send=lambda *a,**k:self.fail("linked path reached upload"))
            self.assertEqual(q.run([job],G,"synthetic"),{"pending":1})

    def test_checksum_change_does_not_reach_network(self):
        from attachment_upload import send_pdf
        with tempfile.TemporaryDirectory() as td:
            f=Path(td)/"a.pdf"; f.write_bytes(b"%PDF-other content")
            def forbidden(*a,**kw):
                self.fail("different file material must not be uploaded")
            r=send_pdf(f,td,"https://dorm.0701000.xyz","token",G,M,"p","t",1797000000,
                       expected_md5=SOURCE["md5"],transport=forbidden)
            self.assertEqual(r["reason"],"source_checksum_mismatch")

    def test_owned_copy_only_removed_after_verified_receipt(self):
        with tempfile.TemporaryDirectory() as td:
            folder=Path(td); original=folder/"wechat-original.pdf"; original.write_bytes(PDF)
            now=[1797000000]
            calls=[]
            sha=hashlib.sha256(PDF).hexdigest()
            def send(path,*args,**opts):
                calls.append(Path(path))
                self.assertTrue(opts["require_receipt"])
                if len(calls)==1:
                    return {"status":"retry"}
                if len(calls)==2:
                    return {"status":"accepted","id":"test","receipt":{"sha256":"0"*64,"size":len(PDF)}}
                return {"status":"accepted","id":"test","receipt":{"sha256":sha,"size":len(PDF)}}
            q=AttachmentQueue(folder/"q.json",seal=bytes.hex,unseal=bytes.fromhex,
                              resolve=lambda *_:None,send=send,clock=lambda:now[0])
            job={**SOURCE,"project":"p","task":"t"}
            q.run([job],G,"synthetic")
            copy=q.stage_owned_pdf(G,M,PDF)
            for _ in range(2):
                now[0]+=901; q.run([],G,"synthetic")
                self.assertTrue(copy.exists())
            now[0]+=901
            q.run([],G,"synthetic")
            self.assertFalse(copy.exists())
            self.assertEqual(original.read_bytes(),PDF)
            self.assertEqual(calls,[copy,copy,copy])

    def test_stage_requires_pending_task_and_refuses_symlink(self):
        with tempfile.TemporaryDirectory() as td:
            folder=Path(td); original=folder/"wechat-original.pdf"; original.write_bytes(PDF)
            q=AttachmentQueue(folder/"q.json",seal=bytes.hex,unseal=bytes.fromhex,resolve=lambda *_:None)
            with self.assertRaises(ValueError):
                q.stage_owned_pdf(G,M,PDF)
            q.run([{**SOURCE,"project":"p","task":"t"}],G,"synthetic")
            with self.assertRaises(ValueError):
                q.stage_owned_pdf(G,M,b"%PDF-other")
            copy=q.stage_owned_pdf(G,M,PDF)
            copy.unlink()
            try:
                copy.symlink_to(original)
            except (OSError,NotImplementedError):
                self.skipTest("symbolic links unavailable")
            with self.assertRaises(ValueError):
                q.stage_owned_pdf(G,M,PDF)
            self.assertEqual(original.read_bytes(),PDF)

    def test_owned_upload_requires_cloud_size_and_sha(self):
        import io
        import json
        from attachment_upload import send_pdf
        class Response(io.BytesIO):
            status=201
        with tempfile.TemporaryDirectory() as td:
            f=Path(td)/"a.pdf";f.write_bytes(PDF)
            sha=hashlib.sha256(PDF).hexdigest()
            metadata={"id":"4ffcde12-3870-4df9-8486-d2bdada877b9","status":"pending"}
            def send(body):
                return send_pdf(f,td,"https://dorm.0701000.xyz","token",G,M,"p","t",1797000000,
                                require_receipt=True,transport=lambda *_a,**_k:Response(json.dumps(body).encode()))
            self.assertEqual(send(metadata)["status"],"retry")
            self.assertEqual(send({**metadata,"stored":True,"sha256":sha,"size":len(PDF)+1})["status"],"retry")
            self.assertEqual(send({**metadata,"stored":True,"sha256":sha,"size":len(PDF)})["receipt"],
                             {"sha256":sha,"size":len(PDF)})

    def test_locked_approved_copy_is_retried_without_upload_after_restart(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as td:
            folder=Path(td); now=[1797000000]; calls=[]
            receipt={"sha256":hashlib.sha256(PDF).hexdigest(),"size":len(PDF)}
            def send(*args,**opts):
                calls.append(True)
                return {"status":"accepted","receipt":receipt}
            def queue():
                return AttachmentQueue(folder/"q.json",seal=bytes.hex,unseal=bytes.fromhex,
                                       resolve=lambda *_:None,send=send,clock=lambda:now[0])
            q=queue()
            q.run([{**SOURCE,"project":"p","task":"t"}],G,"synthetic")
            copy=q.stage_owned_pdf(G,M,PDF)
            now[0]+=901
            with patch.object(Path,"unlink",side_effect=PermissionError):
                q.run([],G,"synthetic")
            self.assertTrue(copy.exists())
            self.assertEqual(calls,[True])
            queue().run([],G,"synthetic")
            self.assertFalse(copy.exists())
            self.assertEqual(calls,[True])
