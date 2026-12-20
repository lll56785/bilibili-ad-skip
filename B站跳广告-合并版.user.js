// ==UserScript==
// @name         B站跳广告-高能波形版
// @namespace    http://tampermonkey.net/
// @version      12.0.0
// @description  B站视频内广告自动跳过：空降报点 +（明确感谢该时间 | 附近≥3条广告词/纯问号 | 两条相近空降报点）任一门槛即跳，起点取点赞最高的报点。无面板无波形
// @author       WorkBuddy
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  const CFG = { maxSkipSec:180, clusterTolSec:2, jumpLeadSec:0.5, minAdHints:3, adHintNearSec:20, minDoublePoints:2, doubleNearSec:30 };

  // 报点意图词（用于放行短数字报点）
  const INTENT = [
    '空降','空指','跳转','跳到','跳至','跳过','快进','直达','指路','导航','带路',
    '到','去','看','正片','开始','这里','这','mark','标记','记号','坐标','位置',
    '处','点','郎','君','酱','大佬','大神','老师','兄','哥','姐','侠','总','爷',
    '工程','直接','接着','接上','续上','速通','从','P','p','集','上','下',
  ];
  // 感谢/结束话语：门槛A用来确认"报点的时间"
  const THANKS = [
    '谢谢','感谢','多谢','感恩','鸣谢','致谢','致敬','thanks','thank','thx','tks','3q','蟹蟹','xiexie',
    '欢迎回来','回来了','回到正片','回正片','正片开始','正片来了','广告结束','广告过了','片头结束','片头过了',
    '结束了','终于开始','终于等到','接上了','续上','继续播','到正片了','正片',
    '成功',
  ];
  // 广告词：门槛B用来佐证报点在广告段
  const CHAPTER_AD = [
    '广告','恰饭','赞助','推广','商单','植入','软广','广子','金主','甲方','口播',
    '合作','免责声明','片头','正片开始','商务','品牌','鸣谢',
  ];
  // 纯问号弹幕（整条只由 ?/？ 组成，可有空白）也算广告词佐证；"我去？！"这类带文字的不算
  function isPureQuestion(text){
    const s=(text||'').replace(/\s+/g,'');
    return s.length>0 && /^[?？]+$/.test(s);
  }
  // 内容数字排除（血量/金额等，不含"号"）
  const CONTENT_CTX = ['血','攻击','法强','防御','金币','经济','伤害','暴击','护甲','魔抗','块钱','块','元','米','岁','%','粉丝','点赞','播放','帧','楼','小时','分钟'];
  const SPAM_NUM = ['233','666','888','999','111','222','333','444','555','777','123','456','789','250','520','1314','2026','0721','1024','911','918','315','886','000','500','1000','2000','3000','4000','5000','6000','7000','8000','9000'];
  const S = {
    runId:0, video:null, bvid:null, cid:null, duration:0,
    autoSegs:[], allSegs:[], jumped:new Set(),
    bvTimer:null, lastBV:null, danmuCache:null,
    jumpVideo:null,
  };

  const fmt=(s)=>{s=Math.max(0,Math.floor(s||0));const m=Math.floor(s/60),ss=s%60;return `${m}:${ss.toString().padStart(2,'0')}`;};
  const log=(m)=>console.log('%c[跳广告]','color:#fb7299;font-weight:bold',m);

  function gmText(url){
    return new Promise((resolve)=>{
      GM_xmlhttpRequest({
        method:'GET', url, timeout:12000,
        headers:{Referer:'https://www.bilibili.com/'},
        onload:(r)=>resolve(r.responseText||''),
        onerror:()=>resolve(''), ontimeout:()=>resolve(''),
      });
    });
  }
  // 二进制响应（分段弹幕 protobuf）
  function gmBuf(url){
    return new Promise((resolve)=>{
      GM_xmlhttpRequest({
        method:'GET', url, timeout:12000, responseType:'arraybuffer',
        headers:{Referer:'https://www.bilibili.com/'},
        onload:(r)=>resolve(r.response||null),
        onerror:()=>resolve(null), ontimeout:()=>resolve(null),
      });
    });
  }
  // protobuf varint：pos 为 {i:n} 的可变游标
  function readVarint(buf,pos){
    let v=0,shift=0,byte;
    do{byte=buf[pos.i++];v+=(byte&0x7f)*Math.pow(2,shift);shift+=7;}while(byte&0x80&&pos.i<buf.length);
    return v;
  }
  // 解析 seg.so 的一个分段：返回 [{t秒,text,likes}]
  // 字段映射（实测）：1=id 2=progress(毫秒) 7=text 15=likes(点赞数)
  function parseSeg(buf){
    const out=[];if(!buf||!buf.length)return out;
    const top={i:0};
    while(top.i<buf.length){
      const key=readVarint(buf,top),field=key>>3,wire=key&7;
      if(wire===2){
        const len=readVarint(buf,top);
        const sub=buf.subarray(top.i,top.i+len);top.i+=len;
        if(field===1){
          let t=0,text='',likes=0;
          const p={i:0};
          while(p.i<sub.length){
            const k=readVarint(sub,p),f=k>>3,w=k&7;
            if(w===0){const val=readVarint(sub,p);if(f===2)t=val/1000;if(f===15)likes=val;}
            else if(w===2){const l=readVarint(sub,p),val=sub.subarray(p.i,p.i+l);p.i+=l;if(f===7){try{text=new TextDecoder('utf-8').decode(val);}catch(e){}}}
            else if(w===5)p.i+=4;
            else if(w===1)p.i+=8;
            else break;
          }
          if(text)out.push({t,text,likes});
        }
      }else if(wire===0){readVarint(buf,top);}
      else if(wire===5)top.i+=4;
      else if(wire===1)top.i+=8;
      else break;
    }
    return out;
  }

  // 解析视频 cid/duration（SPA 切换强制重取）
  function urlBV(){return (location.href.match(/(BV[0-9A-Za-z]+)/)||[])[1]||null;}
  async function resolveInfo(){
    const curBV=urlBV();
    if(curBV)S.bvid=curBV;
    S.cid=null;
    for(let attempt=0; attempt<8 && !S.cid; attempt++){
      try{
        const st=window.__INITIAL_STATE__;
        if(st&&st.videoData){
          const vb=st.videoData.bvid;
          const fresh=!curBV||!vb||vb===curBV;
          if(fresh){
            if(vb)S.bvid=vb;
            if(st.videoData.cid)S.cid=st.videoData.cid;
            if(st.videoData.pages&&st.videoData.pages[0]&&st.videoData.pages[0].cid)S.cid=st.videoData.pages[0].cid;
          }
        }
        const pi=window.__playinfo__||window.__PLAYINFO__;
        if(!S.cid&&pi&&pi.data&&pi.data.cid&&(!curBV||!pi.data.bvid||pi.data.bvid===curBV))S.cid=pi.data.cid;
      }catch(e){}
      if(!S.cid)await new Promise(r=>setTimeout(r,500));
    }
    if(!S.cid){
      try{
        const scripts=document.querySelectorAll('script');
        for(const sc of scripts){
          const m=(sc.textContent||'').match(/"cid"\s*:\s*(\d{4,15})/);
          if(m){S.cid=m[1];break;}
        }
      }catch(e){}
    }
    if(!S.cid){
      const meta=document.querySelector('meta[itemprop="cid"]')||document.querySelector('meta[name="video-cid"]');
      if(meta&&meta.content)S.cid=meta.content;
    }
    if(S.video&&isFinite(S.video.duration)&&S.video.duration>0)S.duration=S.video.duration;
    if(curBV)S.bvid=curBV;
    if(!S.cid&&S.bvid){
      const t=await gmText(`https://api.bilibili.com/x/web-interface/view?bvid=${S.bvid}`);
      if(t&&t.charAt(0)==='{'){
        try{const j=JSON.parse(t);if(j.data){S.cid=(j.data.pages&&j.data.pages[0]&&j.data.pages[0].cid)||j.data.cid;S.duration=j.data.duration||S.duration;}}catch(e){}
      }
    }
    log(`视频 ${S.bvid} cid=${S.cid} 时长=${fmt(S.duration)}`);
  }

  // 弹幕（分段接口带点赞数，XML 兜底）
  async function getDanmu(){
    if(S.danmuCache!==null)return S.danmuCache;
    if(!S.cid){S.danmuCache=[];return [];}
    let items=[];
    // 优先分段接口：带真实点赞数，用于"选点赞数最高的弹幕"
    for(let seg=1;seg<=80;seg++){
      const buf=await gmBuf(`https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=${S.cid}&segment_index=${seg}`);
      if(!buf||!buf.byteLength)break;
      const arr=parseSeg(new Uint8Array(buf));
      if(!arr.length)break;
      items=items.concat(arr);
      if(arr.length<1000&&seg>1)break; // 最后一段通常不满
    }
    if(!items.length){
      // 兜底：XML（无点赞数，likes=0）
      const t=await gmText(`https://comment.bilibili.com/${S.cid}.xml`);
      const re=/<d p="([\d.]+),[^"]*">([\s\S]*?)<\/d>/g;let m;
      while((m=re.exec(t))!==null)items.push({t:parseFloat(m[1]),text:m[2].replace(/&quot;/g,'"').replace(/&amp;/g,'&'),likes:0});
    }
    log(`弹幕 ${items.length} 条（含点赞数）`);
    S.danmuCache=items;return items;
  }

  // 中文数字转阿拉伯
  function cnNum(text){
    const map={'零':0,'一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10,'两':2,
      '壹':1,'贰':2,'叁':3,'肆':4,'伍':5,'陆':6,'柒':7,'捌':8,'玖':9,'拾':10};
    let s=text;
    s=s.replace(/([一二三四五六七八九壹贰叁肆伍陆柒捌玖])?十([一二三四五六七八九壹贰叁肆伍陆柒捌玖])?/g,(m,a,b)=>String((a?map[a]:1)*10+(b?map[b]:0)));
    s=s.replace(/([二三四五六七八九贰叁肆伍陆柒捌玖])十/g,(m,a)=>String(map[a]*10));
    Object.keys(map).forEach(k=>{s=s.split(k).join(String(map[k]));});
    return s;
  }

  // 从弹幕提取报点秒数
  function extractTarget(text,dur){
    if(!text)return null;
    let s=text.replace(/[０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFF10+0x30))
              .replace(/：/g,':').replace(/，/g,' ').replace(/\s+/g,'');
    if(CONTENT_CTX.some(w=>s.indexOf(w)!==-1))return null; // 内容数字排除（通用）
    const intent=INTENT.some(w=>s.toLowerCase().indexOf(w.toLowerCase())!==-1)
              || /P\d+/i.test(s) || /(?:上|下|下一)集/.test(s);
    const cn=cnNum(s);
    let target=null,m;
    if((m=cn.match(/(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?/))){
      target=m[3] ? Number(m[1])*3600+Number(m[2])*60+Number(m[3]) : Number(m[1])*60+Number(m[2]);
    }else if((m=cn.match(/(\d{1,3})分(\d{1,2})(?:秒)?/))){
      target=Number(m[1])*60+Number(m[2]);
    }else if((m=cn.match(/(\d{1,3})\.(\d{2})(?!\d)/))){
      target=Number(m[1])*60+Number(m[2]);
    }else if((m=cn.match(/(\d{1,3})秒(?!钟)/))){
      target=Number(m[1]);
    }else{
      const nums=cn.match(/\d{3,4}/g);
      if(!nums)return null;
      // 重复的相同数字（如「701号701号前来支援」）视为同一报点，去重后仍算一个
      const uniq=nums.filter((n,i)=>nums.indexOf(n)===i);
      if(uniq.length!==1)return null;
      const num=uniq[0];
      if(SPAM_NUM.some(sp=>num===sp||num.indexOf(sp)===0))return null;
      const mm=num.length===4?Number(num.slice(0,2)):Number(num[0]);
      const ss=num.length===4?Number(num.slice(2)):Number(num.slice(1));
      if(ss>=60)return null;
      target=mm*60+ss;
    }
    if(target===null||!isFinite(target))return null;
    if(target<=0||target>=dur)return null;
    // 有明确意图词就放行（短数字也算）；裸数字要求 >=1分钟，避免内容数字误判
    if(!intent&&target<60)return null;
    return {target,text,intent};
  }

  // 双硬门槛：报点 + [A 明确感谢该时间 | B 附近至少3条广告词]；起点取最高赞报点
  function voteSegment(items,dur){
    // 1) 收集空降报点（带真实点赞数）
    const votes=[];
    for(const d of items){
      const r=extractTarget(d.text,dur);
      if(!r)continue;
      const span=r.target-d.t;
      // span<5：贴着目标发的正片弹幕不是提前报点；span 过大：开头刷的远报点梗
      if(span<5||span>CFG.maxSkipSec)continue;
      votes.push({start:d.t,target:r.target,text:r.text,likes:d.likes||0,intent:!!r.intent});
    }
    if(!votes.length)return null;
    // 2) 按目标时间聚类
    votes.sort((a,b)=>a.target-b.target);
    const clusters=[];
    for(const v of votes){
      const c=clusters.find(c=>c.votes.some(x=>Math.abs(x.target-v.target)<=CFG.clusterTolSec));
      if(c)c.votes.push(v);else clusters.push({votes:[v]});
    }
    // 3) 每个簇过双门槛
    const qualified=[];
    for(const c of clusters){
      const tmin=Math.min.apply(null,c.votes.map(v=>v.target));
      const tmax=Math.max.apply(null,c.votes.map(v=>v.target));
      // 门槛A：明确感谢"那条报点的时间"——感谢弹幕含编号且编号==报点编号，落在报点窗口内
      const explicitThanks=items.filter(d=>{
        if(!THANKS.some(w=>d.text.indexOf(w)!==-1))return false;
        if(d.t<tmin-45||d.t>tmax+20)return false;
        const nums=d.text.match(/\d{3,4}/g);
        const uniq=nums?nums.filter((n,i)=>nums.indexOf(n)===i):[];
        if(uniq.length!==1)return false;
        const num=uniq[0];
        const mm=num.length===4?Number(num.slice(0,2)):Number(num[0]);
        const ss=num.length===4?Number(num.slice(2)):Number(num.slice(1));
        const tt=mm*60+ss;
        return ss<60&&tt>=tmin-CFG.clusterTolSec&&tt<=tmax+CFG.clusterTolSec;
      });
      // 门槛B：广告词必须在空降报点弹幕附近（报点发出时刻±adHintNearSec秒），离报点远的不算
      const adHints=items.filter(d=>
        c.votes.some(v=>Math.abs(d.t-v.start)<=CFG.adHintNearSec)
        &&(CHAPTER_AD.some(w=>d.text.indexOf(w)!==-1)||isPureQuestion(d.text)));
      // 门槛C：两条"空降意图"报点、目标时间相近（已由聚类保证），互相印证即可跳。
      // 只认带意图词的报点，避免 703/M249/243 这类剧情裸数字误触发。
      const intentVotes=c.votes.filter(v=>v.intent);
      const twoPoints=intentVotes.length>=CFG.minDoublePoints;
      if(!explicitThanks.length&&adHints.length<CFG.minAdHints&&!twoPoints)continue; // 三门槛都不满足 → 不跳
      qualified.push({c,tmin,tmax,explicitThanks,adHints,twoPoints,intentCount:intentVotes.length});
    }
    if(!qualified.length)return null;
    // 4) 选最优簇：明确感谢优先 → 广告词多 → 目标靠前
    qualified.sort((a,b)=>{
      const sa=[a.explicitThanks.length,a.adHints.length,a.intentCount,-a.tmin];
      const sb=[b.explicitThanks.length,b.adHints.length,b.intentCount,-b.tmin];
      for(let i=0;i<sa.length;i++)if(sa[i]!==sb[i])return sb[i]-sa[i];
      return 0;
    });
    const best=qualified[0];
    // 目标：有明确感谢编号时按其编号精确锚定（701=7:01），否则取簇内最早目标
    let target=best.tmin;
    if(best.explicitThanks.length){
      const num=best.explicitThanks[0].text.match(/\d{3,4}/g)[0];
      const mm=num.length===4?Number(num.slice(0,2)):Number(num[0]);
      const ss=num.length===4?Number(num.slice(2)):Number(num.slice(1));
      const tt=mm*60+ss;
      if(best.c.votes.some(v=>v.target===tt))target=tt;
    }
    // 起点：点赞数最高的报点弹幕的发出时刻（若已越过目标则退回簇内最早发出时刻）
    const pool=best.c.votes.filter(v=>Math.abs(v.target-target)<=CFG.clusterTolSec);
    const byLikes=(pool.length?pool:best.c.votes).slice().sort((a,b)=>b.likes-a.likes);
    let start=byLikes[0].start;
    if(start>=target-1)start=Math.min.apply(null,(pool.length?pool:best.c.votes).map(v=>v.start));
    const conf=best.explicitThanks.length
      ? `明确感谢 ${fmt(target)}`
      : best.adHints.length>=CFG.minAdHints
      ? `${best.adHints.length}条广告词佐证`
      : `${best.intentCount}条相近空降报点互证`;
    return {
      start:Math.max(0,start), end:target,
      reason:`${(pool.length?pool:best.c.votes).length}条报点 → ${fmt(target)} · ${conf} · 起点取最高赞(${byLikes[0].likes}赞)`,
      samples:byLikes.slice(0,3).map(v=>`${v.text.slice(0,12)}@${fmt(v.start)}`),
    };
  }

  // 识别：只用弹幕报点（官方章节跳跃规则已移除）
  function detect(items){
    S.autoSegs=[];
    const seg=voteSegment(items,S.duration);
    if(seg){S.autoSegs=[seg];log(`弹幕报点命中: ${fmt(seg.start)}-${fmt(seg.end)} (${seg.reason}) · ${seg.samples.join(' / ')}`);}
    else log('未识别到广告段');
  }

  function finalize(){
    const out=[];
    for(const seg of S.autoSegs){
      if(!out.length){out.push({start:seg.start,end:seg.end,reason:seg.reason});continue;}
      const last=out[out.length-1];
      if(seg.start<=last.end+1)last.end=Math.max(last.end,seg.end);
      else out.push({start:seg.start,end:seg.end,reason:seg.reason});
    }
    S.allSegs=out;S.jumped.clear();
    log(`最终跳段 ${out.length}: `+out.map(s=>`${fmt(s.start)}-${fmt(s.end)}`).join(','));
  }

  // 自动跳过（只绑定一次监听）
  function initJump(){
    if(!S.video)return;
    if(S.jumpVideo===S.video)return;
    if(S.jumpVideo&&S.jumpVideo.removeEventListener)S.jumpVideo.removeEventListener('timeupdate',onTimeUpdate);
    S.video.addEventListener('timeupdate',onTimeUpdate);
    S.jumpVideo=S.video;
  }
  function onTimeUpdate(){
    if(!S.video)return;
    const ct=S.video.currentTime;
    for(let i=0;i<S.allSegs.length;i++){
      if(S.jumped.has(i))continue;
      const seg=S.allSegs[i];
      if(ct>=seg.start-CFG.jumpLeadSec&&ct<seg.end-1){
        log(`跳过 ${fmt(ct)} → ${fmt(seg.end)} (${seg.reason||''})`);
        try{S.video.currentTime=seg.end;}catch(e){}
        S.jumped.add(i);break;
      }
    }
  }

  // 切换视频时清空旧数据
  function resetForVideo(bv){
    log('切换视频 → '+bv+'，清空旧数据');
    S.cid=null;S.danmuCache=null;
    S.autoSegs=[];S.allSegs=[];S.jumped.clear();
  }

  async function run(){
    S.runId++;const my=S.runId;
    const bv=urlBV()||S.bvid;
    if(bv&&bv!==S.lastBV){resetForVideo(bv);S.lastBV=bv;}
    S.video=document.querySelector('video');
    if(!S.video){
      const obs=new MutationObserver(()=>{S.video=document.querySelector('video');if(S.video){obs.disconnect();run();}});
      obs.observe(document.body,{childList:true,subtree:true});return;
    }
    S.bvid=bv;
    await resolveInfo();if(my!==S.runId)return;
    const items=await getDanmu();if(my!==S.runId)return;
    detect(items);
    finalize();
    initJump();
  }

  function startWatch(){
    if(S.bvTimer)return;
    S.bvTimer=setInterval(()=>{const bv=urlBV();if(bv&&bv!==S.lastBV){log('检测到新视频 '+bv);run();}},2000);
  }

  log('跳广告 core 已加载（本地文件版，改完刷新网页即生效；三门槛：报点+[明确感谢该时间 | 附近≥3条广告词(纯问号算/带文字疑问句不算) | 两条相近空降报点]）');
  startWatch();
  if(document.readyState==='complete'||document.readyState==='interactive')setTimeout(run,600);
  else window.addEventListener('load',()=>setTimeout(run,600));
})();
