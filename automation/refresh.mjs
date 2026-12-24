import { createHash } from 'node:crypto';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import {join} from 'node:path';
import { fileURLToPath } from 'node:url';
import {spawnSync} from 'node:child_process';

const ROOT=fileURLToPath(new URL('../',import.meta.url));
const TAG='https://zenha.net/tag/'+encodeURIComponent('珠江路三大件报价')+'/';
const WP_POSTS="https://zenha.net/wp-json/wp/v2/posts";
const payload=join(ROOT,'docs','quotes.json');
const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
const id=m=>[m.brand,m.model,m.variant].join('|');

function curl(url, timeout=60, retries=2){
  const target=new URL(url);
  if(target.protocol!=='https:'||target.hostname!=='zenha.net') throw new Error('Unexpected source: '+target.origin);
  const out=spawnSync(process.platform==='win32'?'curl.exe':'curl',['-fLsS','--http1.1','--location','--proto-redir','=https','--max-redirs','3','--retry',String(retries),'--retry-max-time',String(timeout*2),'--max-time',String(timeout),target.href],{windowsHide:true,maxBuffer:14000000});
  if(out.error||out.status!==0) throw Error('读取源站失败 '+target.href+' '+String(out.stderr||out.error||'').trim());
  return out.stdout;
}
function links(html) {
  const found=new Map();
  for(const m of html.matchAll(/<h2\b[^>]*wp-block-post-title[^>]*>\s*<a\s+href="([^"]+)"[^>]*>\s*(\d{1,2})月(\d{1,2})日[^<]*三大件报价/giu)){
    const date=new URL(m[1]).pathname.match(/^\/(\d{4})\/(\d{2})\/(\d{2})\//)?.slice(1);
    if(date&&+date[1]===+m[2]&&+date[2]===+m[3]&&!found.has(date.join('-')))found.set(date.join('-'),m[1]);
  }
  return [...found].map(([date,url])=>({date,url}));
}
function archiveReports(posts,month,through){
  if(!Array.isArray(posts)||posts.length>=100) throw Error("报价归档清单不可用");
  const reports=new Map();
  for(const post of posts){
    const date=post?.date?.slice(0,10), title=post?.title?.rendered, url=post?.link;
    if(!date?.startsWith(month)||date>through||typeof title!=="string"||typeof url!=="string")continue;
    const [year,number,day]=date.split("-");
    const parsed=new URL(url);
    if(parsed.protocol!=="https:"||parsed.hostname!=="zenha.net"||!parsed.pathname.startsWith("/"+year+"/"+number+"/"+day+"/"))continue;
    if(new RegExp("^"+Number(number)+"月"+Number(day)+"日[^<]*三大件报价").test(title)&&!reports.has(date))reports.set(date,url);
  }
  return [...reports].map(([date,url])=>({date,url}));
}
function monthArchive(month,through){
  const params=new URLSearchParams({search:"珠江路三大件报价",after:month+"-01T00:00:00",before:through+"T23:59:59",per_page:"100",_fields:"date,link,title"});
  return archiveReports(JSON.parse(curl(WP_POSTS+"?"+params,30).toString("utf8")),month,through);
}
function sourceImages(html) {
  const img=html.match(/class="entry-content[^>]*>[\s\S]{0,1500}?(<img\b[^>]+>)/i)?.[1];
  const source=img?.match(/\ssrc="([^"]+)"/)?.[1];
  if(!source) throw Error('文章中未找到报价表图片');
  const entries=[...(img.match(/\ssrcset="([^"]+)"/)?.[1]??'').matchAll(/(https?:\/\/[^\s,]+)\s+(\d+)w/g)];
  const images=entries.filter(item=>Number(item[2])>=1250).sort((a,b)=>Number(b[2])-Number(a[2])).map(item=>item[1]);
  return [...new Set([source,...images].map(url=>new URL(url.replace(/^http:/,'https:')).href))];
}
function recognizeCpuTable(image){
  const engine=join(ROOT,'automation','quote_ocr.py');
  const result=spawnSync(process.env.MARKET_PYTHON||'python3',[engine,image],{encoding:'utf8',windowsHide:true,timeout:60000,maxBuffer:1200000});
  if(result.error||result.status!==0)throw Error((result.stderr||result.error?.message||'报价图片识别失败').trim());
  return JSON.parse(result.stdout);
}
const IMAGE_PART_BYTES=512*1024;
const IMAGE_BYTES_LIMIT=14_000_000;

async function imagePart(url,start,end,validator){
  const headers={Range:'bytes='+start+'-'+end,'Accept-Encoding':'identity'};
  if(validator) headers['If-Range']=validator;
  let lastError;
  for(let attempt=0;attempt<2;attempt++){
    try{
      const response=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(18000)});
      if((response.status!==206&&response.status!==200)||Number(response.headers.get('content-length'))>IMAGE_BYTES_LIMIT){
        await response.body?.cancel();
        throw Error('分段下载 HTTP '+response.status);
      }
      const data=Buffer.from(await response.arrayBuffer());
      if(!data.length||data.length>IMAGE_BYTES_LIMIT)throw Error('报价图片大小异常');
      if(response.status===200){
        if(start===0)return {data,total:data.length,end:data.length-1};
        throw Error('分段下载期间报价图片发生变化');
      }
      const range=response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if(!range)throw Error('报价图片缺少有效的分段范围');
      const [first,last,total]=range.slice(1).map(Number);
      if(first!==start||last!==Math.min(end,total-1)||last-first+1!==data.length||total>IMAGE_BYTES_LIMIT)
        throw Error('报价图片分段长度不一致');
      const etag=response.headers.get('etag');
      const identity=etag&&!etag.startsWith('W/')?etag:response.headers.get('last-modified');
      if(validator&&identity!==validator)throw Error('分段下载期间报价图片发生变化');
      return {data,total,end:last,validator:identity};
    }catch(error){lastError=error;}
  }
  throw lastError;
}

async function downloadQuoteImage(url){
  if(new URL(url).origin!=='https://zenha.net')throw Error('Invalid quote image origin');
  try{
    const head=await imagePart(url,0,IMAGE_PART_BYTES-1);
    const parts=[head.data];
    for(let start=head.end+1;start<head.total;start+=IMAGE_PART_BYTES*3){
      const ranges=[];
      for(let part=start;part<Math.min(head.total,start+IMAGE_PART_BYTES*3);part+=IMAGE_PART_BYTES)
        ranges.push(imagePart(url,part,Math.min(part+IMAGE_PART_BYTES,head.total)-1,head.validator));
      for(const chunk of await Promise.all(ranges)){
        if(chunk.total!==head.total)throw Error('报价图片长度在下载过程中发生变化');
        parts.push(chunk.data);
      }
    }
    const image=Buffer.concat(parts);
    if(image.length!==head.total)throw Error('报价图片下载不完整');
    return image;
  }catch{
    return curl(url,105,0);
  }
}

async function collectQuotes(article,scratch,check){
  const images=sourceImages(curl(article,35).toString('utf8'));
  const failures=[];
  for(const image of images){
    try{
      const bytes=await downloadQuoteImage(image);
      const imageKey=createHash('sha256').update(bytes).digest('hex');
      const file=join(scratch,imageKey+'.png');
      await writeFile(file,bytes);
      const quotes=recognizeCpuTable(file);
      if(check)check(quotes);
      return quotes;
    }catch(error){failures.push(error.message);}
  }
  throw Error(failures.join('\n'));
}
async function read(path,fallback) {
  try{return JSON.parse(await readFile(path,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;}
}
async function replace(path,text) {
  const temp=path+'.tmp';
  await writeFile(temp,text); await rename(temp,path);
}
async function run(){
  const previous=await read(payload,{models:[],processed:{}});
  const processed={...previous.processed}, coverage={...previous.coverage};
  const data=new Map(previous.models.map(model=>[id(model),model]));
  const verify=process.argv.includes('--verify-ocr');
  const requestedDate=previous.update?.publishThrough;
  const through=verify&&/^\d{4}-\d{2}-\d{2}$/.test(requestedDate??'')&&requestedDate<today?requestedDate:today;
  const month=through.slice(0,7);
  const tagReports=links(curl(TAG,35).toString("utf8")).filter(report=>report.date<=through);
  const archive=monthArchive(month,through);
  if(!tagReports.length&&!archive.length)throw Error("未找到可核对的源站报价文章");
  const reports=new Map(archive.map(report=>[report.date,report.url]));
  for(const {date,url} of tagReports)reports.set(date,url);
  const currentMonth=[...reports.keys()].filter(date=>date.startsWith(month)).sort();
  if(currentMonth.length||!Object.keys(processed).some(date=>date.startsWith(month))) coverage[month]={through,reports:currentMonth};
  const scratch=join(ROOT,".cache");
  await mkdir(scratch,{recursive:true});
  const verifiedDate=[...reports.keys()].sort().at(-1);
  for(const [date,url] of [...reports].sort(([a],[b])=>a.localeCompare(b))){
    const imported=processed[date]===url;
    const inspect=verify&&date===verifiedDate;
    if(imported&&!inspect)continue;
    let check;
    if(imported){
      const old=new Map(previous.models.flatMap(m=>{const point=m.points.find(p=>p.date===date);return point?[[id(m),point.price]]:[];}));
      check=quotes=>{
        const comparable=quotes.filter(m=>old.has(id(m)));
        const matching=comparable.filter(m=>old.get(id(m))===m.price);
        if(comparable.length<Math.min(25,old.size)||matching.length/comparable.length<.94)throw Error('云端读图与该日已核对的历史记录相差过大');
        console.log('核对 '+date+' 原图：识别 '+quotes.length+' 条，与历史核对 '+matching.length+'/'+comparable.length+' 条一致');
      };
    }
    const quotes=await collectQuotes(url,scratch,check);
    if(imported)continue;
    for(const {price,...model} of quotes){
      const key=id(model), series=data.get(key)??{...model,points:[]};
      series.points=series.points.filter(point=>point.date!==date);
      series.points.push({date,price,url});
      data.set(key,series);
    }
    processed[date]=url;
    console.log(date+" "+quotes.length+" 条 CPU 报价");
  }
  const models=[...data.values()].sort((a,b)=>a.brand.localeCompare(b.brand)||a.model.localeCompare(b.model,"en",{numeric:true})||a.variant.localeCompare(b.variant));
  if(!models.length)throw Error("没有可发布的报价");
  for(const model of models)model.points.sort((a,b)=>a.date.localeCompare(b.date));
  await replace(payload,JSON.stringify({models,processed,coverage,update:{checkedAt:new Date().toISOString(),status:"ok",...(process.env.GITHUB_ACTIONS==="true"?{collector:"github-actions"}:{})}})+"\n");
  console.log(models.length+" 个型号及包装组合，覆盖 "+Object.keys(processed).length+" 个报价日");
}
if(process.argv[1]&&fileURLToPath(import.meta.url).toLowerCase()===process.argv[1].toLowerCase())run().catch(error=>{console.error(error.message);process.exitCode=1;});
export {archiveReports,links,sourceImages};

