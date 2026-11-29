/**
 * Read-only NCWU grades/exams candidate parsing.
 *
 * The source evidence currently proves the exam-round XML shape, the
 * per-round request parameters, and one verified-empty exam response. It does
 * NOT include a non-empty exam table or a successful grade table. Accordingly
 * this module may identify verified-empty exams and grade-access restrictions,
 * but it never promotes non-empty rows into trusted academic records.
 */
import {load} from 'cheerio';

const clean=value=>String(value??'').replace(/\s+/g,' ').trim();
const fail=code=>{const error=new Error(code);error.code=code;throw error;};
const ID=/^[A-Za-z0-9_-]{3,50}$/;
const YEAR=/^20\d{2}$/;
const CLASS_PATH=/^[\x21-\x7E]{64,512}$/;

export function extractNcwuExamClassPath(xml){
 if(typeof xml!=='string'||!xml.trim()||xml.length>250_000)
  fail('exam_classpath_unavailable');
 let $;
 try{$=load(xml,{xmlMode:true,decodeEntities:true});}
 catch{fail('exam_classpath_unavailable');}
 const values=$('examArrangeInfo').toArray().map(node=>clean($(node).text()));
 if(values.length!==1||!CLASS_PATH.test(values[0]))
  fail('exam_classpath_unavailable');
 return values[0];
}

export function parseNcwuExamRounds(xml,{studentId}={}){
 if(typeof xml!=='string'||!xml.trim()||xml.length>250_000||!ID.test(studentId||''))
  fail('exam_rounds_unverified');
 let $;
 try{$=load(xml,{xmlMode:true,decodeEntities:true});}
 catch{fail('exam_rounds_unverified');}
 if($('info').length!==1)fail('exam_rounds_unverified');
 const principals=$('info > xh').toArray().map(node=>clean($(node).text()));
 if(principals.length!==1||principals[0]!==studentId)
  fail('authorization_failed');
 const items=$('info > item').toArray();
 // An empty round list is not evidence that the student has no exams.
 if(!items.length||items.length>40)fail('exam_rounds_unverified');
 const rounds=[],seen=new Set();
 for(const node of items){
  const item=$(node);
  const title=clean(item.children('kslcmc').text());
  const xq=clean(item.children('xq_m').text());
  const xn=clean(item.children('xn').text());
  const semesterLabel=clean(item.children('xqmc').text());
  const examRoundCode=clean(item.children('kslcdm').text());
  if(!YEAR.test(xn)||!['0','1','2'].includes(xq)||
     !title||title.length>60||!semesterLabel||semesterLabel.length>30||
     !/^[A-Za-z0-9_-]{1,24}$/.test(examRoundCode))
   fail('exam_rounds_unverified');
  const term=String(Number(xn))+'-'+String(Number(xn)+1)+'-'+String(Number(xq)+1);
  const key=[xn,xq,examRoundCode].join(':');
  if(seen.has(key))fail('exam_rounds_unverified');
  seen.add(key);
  rounds.push({roundKey:key,term,xn,xq,title,semesterLabel,examRoundCode});
 }
 return rounds;
}

export function buildNcwuExamDetailBody(round){
 if(!round||!YEAR.test(String(round.xn||''))||
    !['0','1','2'].includes(String(round.xq||''))||
    !/^[A-Za-z0-9_-]{1,24}$/.test(String(round.examRoundCode||''))||
    typeof round.title!=='string'||!round.title.trim()||round.title.length>60)
  fail('exam_rounds_unverified');
 return new URLSearchParams({
  xnxq:String(round.xn)+String(round.xq),
  kslc:String(round.examRoundCode),
  xn:String(round.xn),
  xq:String(round.xq),
  title:round.title
 }).toString();
}

export function parseNcwuExamScheduleStatus(html,round){
 if(typeof html!=='string'||!html.trim()||html.length>650_000||
    !round||!YEAR.test(String(round.xn||''))||
    !['0','1','2'].includes(String(round.xq||''))||
    typeof round.semesterLabel!=='string'||!round.semesterLabel)
  fail('exam_response_unverified');
 const $=load(html,{decodeEntities:true});
 const body=clean($('body').text()||$.root().text());
 const compact=body.replace(/\s+/g,'');
 const heading='华北水利水电大学考试安排表';
 const academicYear=String(Number(round.xn))+'-'+String(Number(round.xn)+1)+'学年';
 const semesterHeading=academicYear+round.semesterLabel;
 if(!compact.includes(heading)||!compact.includes(semesterHeading))
  fail('exam_response_unverified');
 if(compact.includes('没有检索到记录'))
  return {status:'verified_empty',term:round.term,roundKey:round.roundKey};
 const tables=$('table').toArray();
 const rowCount=tables.reduce((sum,table)=>sum+Math.max(0,$(table).find('tr').length-1),0);
 if(!tables.length||rowCount<1)fail('exam_response_unverified');
 const headerRows=tables.map(table=>$(table).find('tr').first()
  .children('th,td').toArray().map(cell=>clean($(cell).text()))
  .filter(Boolean).slice(0,16)).filter(row=>row.length);
 return {
  status:'review_required',
  term:round.term,
  roundKey:round.roundKey,
  rowCount,
  headers:headerRows[0]||[]
 };
}

function controlValue($,form,name){
 const select=$(form).find('select[name="'+name+'"]');
 if(select.length===1){
  const options=select.find('option').toArray().map(node=>({
   value:String($(node).attr('value')??$(node).text()).trim(),
   selected:$(node).attr('selected')!==undefined
  })).filter(option=>option.value);
  const selected=options.filter(option=>option.selected);
  if(selected.length===1)return selected[0].value;
  if(selected.length===0&&options.length===1)return options[0].value;
  return null;
 }
 const inputs=$(form).find('input[name="'+name+'"]');
 if(inputs.length===1)return String($(inputs[0]).attr('value')??'').trim()||null;
 return null;
}
function fixedControlExists($,form,name,value){
 const select=$(form).find('select[name="'+name+'"]');
 if(select.length===1)return select.find('option').toArray()
  .some(node=>String($(node).attr('value')??'').trim()===value);
 const inputs=$(form).find('input[name="'+name+'"]');
 return inputs.length===1&&String($(inputs[0]).attr('value')??'').trim()===value;
}

/**
 * Derive the documented "入学以来 / 有效成绩 / 主修" query only when the
 * live page exposes all required controls and unambiguous year selections.
 */
export function buildNcwuGradeQuery(html){
 if(typeof html!=='string'||!html.trim()||html.length>650_000)
  return {status:'form_review_required'};
 const compact=html.replace(/\s+/g,'');
 if(compact.includes('凭证已失效')||compact.includes('请重新登录')||
    compact.includes('登录超时'))fail('authorization_failed');
 const $=load(html,{decodeEntities:true});
 const forms=$('form').toArray().filter(form=>{
  const node=$(form);
  return node.find('[name="sjxz"]').length&&node.find('[name="ysyx"]').length&&
   node.find('[name="rxnj"]').length&&node.find('[name="nj"]').length;
 });
 if(forms.length!==1)return {status:'form_review_required'};
 const form=forms[0];
 const action=String($(form).attr('action')??'').trim();
 if(action&&!/(?:^|\\/)xscj\\.stuckcj_data\\.jsp(?:[?#]|$)/i.test(action))
  return {status:'form_review_required'};
 if(!fixedControlExists($,form,'sjxz','sjxz1')||
    !fixedControlExists($,form,'ysyx','yscj'))
  return {status:'form_review_required'};
 const rxnj=controlValue($,form,'rxnj'),nj=controlValue($,form,'nj');
 if(!YEAR.test(rxnj||'')||!YEAR.test(nj||''))
  return {status:'form_review_required'};
 return {status:'ready',params:{
  sjxz:'sjxz1',ysyx:'yscj',zx:'1',fx:'0',wz:'0',rxnj,nj
 }};
}

export function parseNcwuGradeAccessStatus(body){
 if(typeof body!=='string'||!body.trim()||body.length>650_000)
  fail('grade_response_unverified');
 const compact=body.replace(/\s+/g,'');
 if(compact.includes('凭证已失效')||compact.includes('请重新登录')||
    compact.includes('登录超时'))
  fail('authorization_failed');
 if(compact.includes('你还有未评教的课程，不允许查看成绩'))
  return {status:'blocked_by_evaluation',reason:'teaching_evaluation_required'};
 if(/^\s*[\[{]/.test(body)){
  try{
   const parsed=JSON.parse(body);
   return {status:'schema_review_required',
    responseType:'json',
    rootType:Array.isArray(parsed)?'array':parsed&&typeof parsed==='object'?'object':'scalar'};
  }catch{fail('grade_response_unverified');}
 }
 const $=load(body,{decodeEntities:true});
 const tables=$('table').toArray();
 if(tables.length){
  const rowCount=tables.reduce((sum,table)=>sum+Math.max(0,$(table).find('tr').length-1),0);
  const headers=tables.map(table=>$(table).find('tr').first()
   .children('th,td').toArray().map(cell=>clean($(cell).text()))
   .filter(Boolean).slice(0,16)).filter(row=>row.length);
  return {status:'schema_review_required',responseType:'html',tableCount:tables.length,
   rowCount,headers:headers[0]||[]};
 }
 return {status:'unrecognized_response',responseType:'html',tableCount:0,rowCount:0,headers:[]};
}
