import assert from 'node:assert/strict';
import {
 buildNcwuExamDetailBody,buildNcwuGradeQuery,extractNcwuExamClassPath,
 parseNcwuExamRounds,parseNcwuExamScheduleStatus,parseNcwuGradeAccessStatus
} from '../lib/academic-ncwu-academic-candidates.mjs';
import {makeNcwuQingguoServerAdapter} from '../lib/academic-ncwu-qingguo-server.mjs';
import {collectVerifiedNcwu} from '../lib/academic-ncwu-verified-sync.mjs';

const student='20260001';
const password='SYNTHETIC-ONLY-PASSWORD';
const token='A'.repeat(240);
const SCHOOL='https://jwmis.ncwu.edu.cn';
const SERVICE=SCHOOL+'/hsjw/caslogin';
const ENTRY=SCHOOL+'/hsjw/student/xkjg.wdkb.jsp';
const principal='<html><input id="xh" value="'+student+'">'+
 '<input id="xn" value="2026"><input id="xq_m" value="1"></html>';
const directForm='<html><form method="post" action="/hsjw/cas/logon.action">'+
 '<input name="username"><input type="password" name="password">'+
 '<input type="hidden" name="loginmethod" value="plain"></form></html>';
const roundsXml='<?xml version="1.0" encoding="UTF-8"?><info><xh>'+student+'</xh>'+
 '<item><kslcmc>9-12周</kslcmc><xq_m>0</xq_m><xn>2026</xn>'+
 '<xqmc>第一学期</xqmc><kslcdm>2</kslcdm></item>'+
 '<item><kslcmc>19周</kslcmc><xq_m>1</xq_m><xn>2025</xn>'+
 '<xqmc>第二学期</xqmc><kslcdm>6</kslcdm></item></info>';
const gradeForm='<html><form action="xscj.stuckcj_data.jsp">'+
 '<select name="sjxz"><option value="sjxz1" selected>入学以来</option>'+
 '<option value="sjxz2">学年</option></select>'+
 '<select name="ysyx"><option value="yscj" selected>有效成绩</option>'+
 '<option value="yxcj">已修</option></select>'+
 '<select name="rxnj"><option value="2026" selected>2026</option></select>'+
 '<select name="nj"><option value="2026" selected>2026</option></select></form></html>';
const noExam=(year,semester)=>'<html><body><h1>华北水利水电大学考试安排表</h1>'+
 '<div>'+year+'学年'+semester+'</div><p>没有检索到记录!</p></body></html>';
const examRow=(year,semester)=>'<html><body><h1>华北水利水电大学考试安排表</h1>'+
 '<div>'+year+'学年'+semester+'</div><table><tr><th>课程</th><th>日期</th></tr>'+
 '<tr><td>高等数学</td><td>2026-12-21</td></tr></table></body></html>';

function response(status,body='',headers={}){
 return new Response(body,{status,headers});
}
function school({nonEmptyExam=false,gradeMode='blocked',principalId=student}={}){
 const calls=[];
 async function fetcher(raw,options={}){
  const url=new URL(raw),method=options.method||'GET';
  const body=String(options.body??'');
  const cookie=options.headers?.cookie||options.headers?.Cookie||'';
  calls.push({path:url.pathname,method,body,cookie,host:url.hostname});
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/caslogin'&&method==='GET')
   return response(200,directForm,{'content-type':'text/html; charset=utf-8'});
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/cas/logon.action'&&method==='POST'){
   const p=new URLSearchParams(body);
   assert.equal(p.get('username'),student);
   assert.equal(p.get('password'),password);
   assert.equal(p.get('loginmethod'),'plain');
   return response(302,'',{location:SCHOOL+'/hsjw/frame/authorized.jsp',
    'set-cookie':'QG_SESS=synthetic-session; Path=/hsjw/; Secure'});
  }
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/frame/authorized.jsp')
   return response(200,'<html>authorized synthetic school session</html>',{'content-type':'text/html; charset=utf-8'});
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/student/xkjg.wdkb.jsp'){
   assert.ok(cookie.includes('QG_SESS=synthetic-session'));
   return response(200,principal.replace(student,principalId),{'content-type':'text/html; charset=utf-8'});
  }
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/student/data/classPath.xml'){
   assert.ok(cookie.includes('QG_SESS=synthetic-session'));
   // ASCII-only fixture intentionally exercises the GBK decoder path.
   return response(200,'<?xml version="1.0" encoding="gbk"?><root><examArrangeInfo>'+
    token+'</examArrangeInfo></root>',{'content-type':'application/xml; charset=gbk'});
  }
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/STU_DynamicInitDataAction.do'&&method==='POST'){
   assert.ok(cookie.includes('QG_SESS=synthetic-session'));
   assert.equal(new URLSearchParams(body).get('classPath'),token);
   return response(200,roundsXml,{'content-type':'application/xml; charset=utf-8'});
  }
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/student/ksap.ksapb_date.jsp'&&method==='POST'){
   assert.ok(cookie.includes('QG_SESS=synthetic-session'));
   const p=new URLSearchParams(body);
   const year=p.get('xn'),term=p.get('xq');
   assert.equal(p.get('xnxq'),year+term);
   assert.equal(p.get('kslc'),term==='0'?'2':'6');
   assert.equal(p.get('title'),term==='0'?'9-12周':'19周');
   if(nonEmptyExam&&term==='0')return response(200,examRow('2026-2027','第一学期'),
    {'content-type':'text/html; charset=utf-8'});
   return response(200,term==='0'?noExam('2026-2027','第一学期'):
    noExam('2025-2026','第二学期'),{'content-type':'text/html; charset=utf-8'});
  }
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/student/xscj.stuckcj.jsp'){
   assert.ok(cookie.includes('QG_SESS=synthetic-session'));
   return response(200,gradeForm,{'content-type':'text/html; charset=utf-8'});
  }
  if(url.hostname==='jwmis.ncwu.edu.cn'&&url.pathname==='/hsjw/student/xscj.stuckcj_data.jsp'&&method==='POST'){
   assert.ok(cookie.includes('QG_SESS=synthetic-session'));
   const p=new URLSearchParams(body);
   assert.equal(p.get('sjxz'),'sjxz1');
   assert.equal(p.get('ysyx'),'yscj');
   assert.equal(p.get('zx'),'1');
   assert.equal(p.get('fx'),'0');
   assert.equal(p.get('wz'),'0');
   assert.equal(p.get('rxnj'),'2026');
   assert.equal(p.get('nj'),'2026');
   if(gradeMode==='blocked')return response(200,
    '<html>你还有未评教的课程，不允许查看成绩！</html>',
    {'content-type':'text/html; charset=utf-8'});
   if(gradeMode==='json')return response(200,'{"rows":[]}',
    {'content-type':'application/json; charset=utf-8'});
   return response(200,'<table><tr><th>课程</th><th>成绩</th></tr>'+
    '<tr><td>大学英语</td><td>88</td></tr></table>',
    {'content-type':'text/html; charset=utf-8'});
  }
  throw new Error('Unexpected synthetic request: '+method+' '+url.href);
 }
 return {fetcher,calls};
}

const classPathXml='<root><examArrangeInfo>'+token+'</examArrangeInfo></root>';
assert.equal(extractNcwuExamClassPath(classPathXml),token);
assert.throws(()=>extractNcwuExamClassPath('<root><examArrangeInfo>examArrangeInfo</examArrangeInfo></root>'),
 e=>e.code==='exam_classpath_unavailable');
const rounds=parseNcwuExamRounds(roundsXml,{studentId:student});
assert.equal(rounds.length,2);
assert.equal(rounds[0].term,'2026-2027-1');
assert.equal(rounds[1].term,'2025-2026-2');
const firstBody=new URLSearchParams(buildNcwuExamDetailBody(rounds[0]));
assert.equal(firstBody.get('xnxq'),'20260');
assert.equal(firstBody.get('kslc'),'2');
assert.equal(firstBody.get('xn'),'2026');
assert.equal(firstBody.get('xq'),'0');
assert.equal(firstBody.get('title'),'9-12周');
assert.throws(()=>parseNcwuExamRounds(roundsXml,{studentId:'OTHER_STUDENT'}),
 e=>e.code==='authorization_failed');
assert.throws(()=>parseNcwuExamRounds('<info><xh>'+student+'</xh></info>',{studentId:student}),
 e=>e.code==='exam_rounds_unverified');
assert.equal(parseNcwuExamScheduleStatus(noExam('2026-2027','第一学期'),rounds[0]).status,
 'verified_empty');
assert.equal(parseNcwuExamScheduleStatus(examRow('2026-2027','第一学期'),rounds[0]).status,
 'review_required');
assert.equal(parseNcwuGradeAccessStatus('你还有未评教的课程，不允许查看成绩！').status,
 'blocked_by_evaluation');
assert.equal(parseNcwuGradeAccessStatus('{"rows":[]}').responseType,'json');
assert.equal(buildNcwuGradeQuery(gradeForm).status,'ready');
assert.equal(buildNcwuGradeQuery('<html><form></form></html>').status,'form_review_required');
assert.equal(buildNcwuGradeQuery(gradeForm.replace('xscj.stuckcj_data.jsp','unexpected.jsp')).status,
 'form_review_required');
assert.throws(()=>buildNcwuGradeQuery('<html>凭证已失效</html>'),
 e=>e.code==='authorization_failed');

const emptySchool=school();
const adapter=makeNcwuQingguoServerAdapter({fetcher:emptySchool.fetcher,trustedSyncEnabled:true});
const login=await adapter.login({username:student,password});
const reader=await adapter.forSession({session:login.session,userId:'owner-synthetic'});
const proof=await reader.verifySession();
const exams=await reader.readExamCandidate({session:proof.session});
assert.equal(exams.status,'verified_empty');
assert.equal(exams.roundCount,2);
assert.ok(exams.rounds.every(round=>round.status==='verified_empty'));
assert.ok(!JSON.stringify(exams).includes('QG_SESS'));
const verifiedEmpty=await reader.readSection({kind:'exams',session:proof.session});
assert.deepEqual(verifiedEmpty,{kind:'exams',complete:true,verifiedEmpty:true,records:[]});
const grades=await reader.readGradeAccessCandidate({session:proof.session});
assert.deepEqual(grades,{status:'blocked_by_evaluation',reason:'teaching_evaluation_required'});
await assert.rejects(()=>reader.readSection({kind:'grades',session:proof.session}),
 e=>e.code==='grades_blocked_by_evaluation');
await assert.rejects(()=>reader.readExamCandidate({session:{
 studentId:'OTHER_STUDENT',semester:proof.session.semester
 }}),e=>e.code==='authorization_failed');
assert.ok(emptySchool.calls.every(call=>call.host==='jwmis.ncwu.edu.cn'));
assert.ok(emptySchool.calls.some(call=>call.path==='/hsjw/STU_DynamicInitDataAction.do'&&call.method==='POST'));
assert.equal(emptySchool.calls.filter(call=>call.path==='/hsjw/student/ksap.ksapb_date.jsp').length,4,\n 'readSection re-reads both rounds instead of trusting a cached candidate');
assert.equal(emptySchool.calls.filter(call=>call.path==='/hsjw/student/xscj.stuckcj_data.jsp').length,2,\n 'readSection rechecks the live grade-access state');
assert.ok(emptySchool.calls.every(call=>call.path!=='/hsjw/jw/output/excel.action'),
 'the candidate reader never calls the Excel export endpoint');

const nonEmptySchool=school({nonEmptyExam:true,gradeMode:'table'});
const nonEmptyAdapter=makeNcwuQingguoServerAdapter({
 fetcher:nonEmptySchool.fetcher,trustedSyncEnabled:true
});
const nonEmptyLogin=await nonEmptyAdapter.login({username:student,password});
const nonEmptyReader=await nonEmptyAdapter.forSession({
 session:nonEmptyLogin.session,userId:'owner-nonempty'
});
const nonEmptyProof=await nonEmptyReader.verifySession();
const examReview=await nonEmptyReader.readExamCandidate({session:nonEmptyProof.session});
assert.equal(examReview.status,'review_required');
assert.equal(examReview.rounds[0].rowCount,1);
assert.deepEqual(examReview.rounds[0].headers,['课程','日期']);
await assert.rejects(()=>nonEmptyReader.readSection({
 kind:'exams',session:nonEmptyProof.session
}),e=>e.code==='exams_review_pending');
const gradeReview=await nonEmptyReader.readGradeAccessCandidate({session:nonEmptyProof.session});
assert.equal(gradeReview.status,'schema_review_required');
await assert.rejects(()=>nonEmptyReader.readSection({
 kind:'grades',session:nonEmptyProof.session
}),e=>e.code==='grades_review_pending');

const reviewReader={
 provider:'ncwu',
 verifySession:async()=>({authorized:true,scope:'self',school:'ncwu',provider:'ncwu',
  identityBound:true,principalBoundTo:'owner-candidate',
  officialOrigin:SCHOOL,session:{studentId:student,semester:'2026-2027-1'}}),
 readSection:async()=>{const error=new Error('grades_blocked_by_evaluation');
  error.code='grades_blocked_by_evaluation';throw error;}
};
await assert.rejects(()=>collectVerifiedNcwu(reviewReader,'owner-candidate',{kinds:['grades']}),
 e=>e.code==='grades_blocked_by_evaluation',
 'business restrictions must remain distinct from upstream failures');
const expiredReader={...reviewReader,readSection:async()=>{
 const error=new Error('authorization_failed');error.code='authorization_failed';throw error;
}};
await assert.rejects(()=>collectVerifiedNcwu(expiredReader,'owner-candidate',{kinds:['grades']}),
 e=>e.code==='authorization_failed',
 'mid-read session expiry must not be downgraded to upstream failure');

const jsonSchool=school({gradeMode:'json'});
const jsonAdapter=makeNcwuQingguoServerAdapter({
 fetcher:jsonSchool.fetcher,trustedSyncEnabled:true
});
const jsonLogin=await jsonAdapter.login({username:student,password});
const jsonReader=await jsonAdapter.forSession({
 session:jsonLogin.session,userId:'owner-json'
});
const jsonProof=await jsonReader.verifySession();
const jsonGrade=await jsonReader.readGradeAccessCandidate({session:jsonProof.session});
assert.deepEqual(jsonGrade,{status:'schema_review_required',responseType:'json',rootType:'object'});

const wrongPrincipal=school({principalId:'OTHER_STUDENT'});
const wrongAdapter=makeNcwuQingguoServerAdapter({
 fetcher:wrongPrincipal.fetcher,trustedSyncEnabled:true
});
await assert.rejects(()=>wrongAdapter.login({username:student,password}),
 e=>e.code==='authorization_failed');

console.log('NCWU grades/exams candidate transport: owner binding, XML/GBK decoding, exam round params, verified-empty handling, evaluation restriction, JSON/HTML review gates passed');
