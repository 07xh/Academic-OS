"""Opt-in spool for already-authorized, exactly matched local PDFs; never deletes source files."""
import hashlib
import json
import os
import stat
import uuid
import re
import time
from pathlib import Path

from attachment_upload import MAX, send_pdf
from message_enrichment import resolve_relay_pdf

ORIGIN="https://dorm.0701000.xyz"
KEY=re.compile(r"^[A-Za-z0-9_-]{43}$")
MAX_JOBS=40
TTL=7*86400
RETRY=15*60
MAX_ATTEMPTS=12
OWNED_FILE=re.compile(r'^[a-f0-9]{32}\.pdf$')

def enabled_group(settings, selected):
    group=settings.get("attachmentRelayGroup")
    return group if settings.get("attachmentRelayEnabled") is True and isinstance(group,str) and KEY.fullmatch(group) and group in selected else None

def strip_sources(records):
    candidates=[]
    for record in records:
        sources=[]
        for a in record.get("attachments",[]):
            if isinstance(a,dict):
                source=a.pop("_relaySource",None)
                if isinstance(source,dict):
                    sources.append(source)
        if sources:
            candidates.append((record,sources))
    return candidates

def jobs_for(candidates, confirmed, group):
    jobs=[]
    for record,sources in candidates:
        target=confirmed.get(record.get("candidateKey"))
        if (not target or record.get("chatKey")!=group or record.get("action","create")!="create"
                or record.get("manualReview") or record.get("unresolvedQuote")
                or record.get("scopeStatus") in ("out_of_scope","unscoped")):
            continue
        for source in sources:
            if source.get("group")==group:
                jobs.append({**source,"project":target[0],"task":target[1]})
    return jobs

def queue_one(records, confirmed, group):
    return jobs_for(strip_sources(records),confirmed,group)

class AttachmentQueue:
    def __init__(self,path,*,seal,unseal,write_json=None,resolve=None,send=send_pdf,clock=time.time):
        self.path=Path(path)
        self.seal,self.unseal,self.write_json=seal,unseal,write_json
        self.resolve,self.send,self.clock=resolve,send,clock

    def _load(self):
        try:
            with self.path.open("r",encoding="utf-8") as f:
                data=json.loads(f.read(512*1024))
        except FileNotFoundError:
            return {}
        if not isinstance(data,dict) or not isinstance(data.get("sealed"),str):
            raise ValueError("invalid_attachment_queue")
        v=json.loads(self.unseal(data["sealed"]))
        if not isinstance(v,dict) or len(v)>MAX_JOBS:
            raise ValueError("invalid_attachment_queue")
        return v

    def _save(self,state):
        obj={"sealed":self.seal(json.dumps(state,separators=(",",":"),ensure_ascii=False).encode())}
        if self.write_json:
            self.write_json(self.path,obj)
            return
        with self.path.with_suffix(".tmp").open("w",encoding="utf-8") as f:
            json.dump(obj,f)
        self.path.with_suffix(".tmp").replace(self.path)

    def _owned_directory(self, create=False):
        parent=self.path.parent.resolve(strict=True)
        directory=parent/"xiaoxu-relay-owned-pdfs"
        if create:
            directory.mkdir(mode=0o700,exist_ok=True)
        st=directory.lstat()
        if (not stat.S_ISDIR(st.st_mode) or self._reparse(st)
                or directory.resolve(strict=True)!=directory):
            raise ValueError("unsafe_attachment_directory")
        return directory

    @staticmethod
    def _reparse(st):
        return bool(getattr(st,"st_file_attributes",0)&getattr(stat,"FILE_ATTRIBUTE_REPARSE_POINT",0x400))

    @classmethod
    def _identity(cls, st):
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or cls._reparse(st):
            raise ValueError("unowned_attachment_pdf")
        return [st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns]

    def _owned_path(self, record):
        name=record.get("name")
        if not isinstance(name,str) or not OWNED_FILE.fullmatch(name):
            raise ValueError("unowned_attachment_pdf")
        path=self._owned_directory()/name
        if self._identity(path.lstat())!=record.get("identity"):
            raise ValueError("attachment_copy_changed")
        with path.open("rb") as f:
            if self._identity(os.fstat(f.fileno()))!=record["identity"]:
                raise ValueError("attachment_copy_changed")
            contents=f.read(MAX+1)
        if (len(contents)>MAX or hashlib.sha256(contents).hexdigest()!=record.get("sha256")
                or self._identity(path.lstat())!=record["identity"]):
            raise ValueError("attachment_copy_changed")
        return path

    def stage_owned_pdf(self, group, message, data):
        """Register a new app-owned copy only for an existing matched pending job."""
        if not isinstance(group,str) or not KEY.fullmatch(group) or not isinstance(message,str) or not KEY.fullmatch(message):
            raise ValueError("invalid_attachment_scope")
        state=self._load()
        job=state.get(message)
        if (not job or job["group"]!=group or job["status"]!="pending"
                or job["expires"]<=int(self.clock()) or not job.get("task") or not job.get("project")):
            raise ValueError("attachment_not_pending")
        if (not isinstance(data,bytes) or not 5<=len(data)<=MAX or not data.startswith(b"%PDF-")
                or hashlib.md5(data,usedforsecurity=False).hexdigest()!=job["md5"]):
            raise ValueError("invalid_attachment_copy")
        if "owned" in job:
            return self._owned_path(job["owned"])
        path=self._owned_directory(create=True)/(uuid.uuid4().hex+".pdf")
        with path.open("xb") as f:
            f.write(data)
            f.flush()
            identity=self._identity(os.fstat(f.fileno()))
        metadata={"name":path.name,"identity":identity,"sha256":hashlib.sha256(data).hexdigest()}
        state[message]={**job,"owned":metadata}
        self._save(state)   # No wildcard cleanup, even if the spool write is interrupted.
        return path

    @staticmethod
    def _receipt_matches(owned, receipt):
        return (isinstance(receipt,dict) and receipt.get("sha256")==owned["sha256"]
                and type(receipt.get("size")) is int and receipt["size"]==owned["identity"][2])

    def _cleanup_verified(self,pending,group):
        for job in pending.values():
            owned=job.get("owned")
            if (job.get("group")!=group or job.get("status")!="sent" or not isinstance(owned,dict)
                    or not self._receipt_matches(owned,job.get("receipt"))):
                continue
            try:
                self._owned_path(owned).unlink()
            except (OSError,ValueError):
                # Locked, missing or replaced file: never scan or try a different path.
                pass

    def run(self,jobs,group,token):
        if not isinstance(group,str) or not KEY.fullmatch(group):
            return {}
        now=int(self.clock())
        stored={k:v for k,v in self._load().items() if int(v.get("expires",0))>now}
        pending=dict(stored)
        for j in jobs:
            if len(pending)>=MAX_JOBS:
                break
            key=j.get("message")
            if (j.get("group")!=group or not isinstance(key,str) or not KEY.fullmatch(key)
                or not re.fullmatch(r"[a-f0-9]{32}",str(j.get("md5","")))
                or not j.get("project") or not j.get("task")):
                continue
            if key in pending:
                if (pending[key].get("project"),pending[key].get("task")) != (j["project"],j["task"]):
                    pending[key]={**pending[key],"status":"review"}
                continue
            pending[key]={**j,"expires":now+TTL,"next":now,"attempts":0,"status":"pending"}
        for key,job in sorted(pending.items(),key=lambda z:z[1]["next"]):
            if job["group"]!=group or job["next"]>now or job["status"]!="pending":
                continue
            owned=job.get("owned")
            try:
                if owned:
                    file=self._owned_path(owned)
                elif self.resolve:
                    file=self.resolve(job["root"],job["sent"],job["name"])
                else:
                    file=resolve_relay_pdf(job["root"],job["sent"],job["name"],job["md5"],MAX)
            except (OSError,ValueError):
                pending[key]={**job,"status":"review"}
                continue
            if file is None:
                pending[key]={**job,"next":now+RETRY}
                continue
            try:
                opts={"expected_md5":job["md5"]}
                if owned:
                    opts["require_receipt"]=True
                reply=self.send(file,file.parent,ORIGIN,token,group,key,job["project"],job["task"],job["sent"],**opts)
            except (OSError,ValueError):
                reply={"status":"retry"}
            if reply["status"]=="disabled":
                # Preserve old backlog; discard anything newly queued this round.
                return {"disabled":True}
            attempts=job["attempts"]+1
            status=reply["status"]
            if owned and status=="accepted":
                if self._receipt_matches(owned,reply.get("receipt")):
                    job={**job,"receipt":reply["receipt"]}
                else:
                    status="retry"
            pending[key]={**job,"next":now+RETRY,"attempts":attempts,
                          "status":"sent" if status=="accepted" else "pending" if status=="retry" and attempts<MAX_ATTEMPTS else "review"}
            break  # At most one network attempt per scheduler pass.
        if pending!=stored or self.path.exists():
            self._save(pending)
        self._cleanup_verified(pending,group)
        return {"pending":sum(j["status"]=="pending" and j["group"]==group for j in pending.values())}
