import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTrace, createTraceReader, matchingEvents, MAX_BYTES, MAX_LINES, MAX_LINE_CHARS, MAX_EVENTS, MAX_EVENT_CHARS, MAX_TOTAL_CHARS, EXAMPLE } from '../site/assets/trace-parser.mjs';
import { mountTraceViewer, openTrace, listHeight, listPinned, listRatio } from '../site/assets/trace-replay.mjs';
import { serveTrace, CHUNK_BYTES } from '../site/assets/trace-worker.mjs';
import { syntheticLines } from './trace-synthetic.mjs';
const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n');
const claude = (type, content, extra = {}) => ({ type, message: { content }, ...extra });
const codex = payload => ({ type: 'response_item', payload });

test('synthetic example covers both formats and links each result to its own call', () => {
  const parsed = parseTrace(EXAMPLE);
  assert.equal(parsed.records, 7);
  assert.equal(parsed.events.length, 7);
  assert.equal(parsed.malformed + parsed.unsupported, 0);
  assert.deepEqual(parsed.formats, ['Codex', 'Claude Code']);
  const results = parsed.events.filter(e => e.kind === 'tool result');
  assert.deepEqual(results.map(e => [e.tool, e.callEventId, e.failed]), [['shell', 2, undefined], ['Read', 5, true]]);
});

test('Claude multi-block text, calls and results preserve source evidence', () => {
  const parsed = parseTrace(jsonl([
    claude('assistant', [{ type: 'text', text: 'First' }, { type: 'text', text: 'Second' }, { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'example' } }], { timestamp: 'bad timestamp' }),
    claude('user', [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'value' }, { type: 'image', source: {} }], is_error: true }]),
    { type: 'result', result: 'Run stopped', is_error: true },
    { type: 'system', subtype: 'compact_boundary' },
  ]));
  assert.deepEqual(parsed.events.map(e => [e.line, e.kind]), [[1,'assistant'],[1,'assistant'],[1,'tool call'],[2,'tool result'],[3,'result'],[4,'system']]);
  assert.deepEqual(parsed.events.slice(0, 2).map(e => e.text), ['First', 'Second']);
  assert.equal(parsed.events[0].validTimestamp, false);
  assert.equal(parsed.events[3].text, 'value\n[Non-text result omitted]');
  assert.equal(parsed.events[3].tool, 'Read');
});

test('file order wins over timestamps; empty/unknown/invalid lines remain accounted for', () => {
  const parsed = parseTrace('\uFEFF' + jsonl([
    claude('user', 'late', { timestamp: '2026-12-14T09:00:02Z' }),
    claude('assistant', 'early', { timestamp: '2026-12-14T09:00:01Z' }),
    { type: 'future_record' }, null, [],
  ]) + '\nnot JSON\n\n');
  assert.deepEqual(parsed.events.map(e => e.text), ['late','early']);
  assert.equal(parsed.records, 6);
  assert.equal(parsed.malformed, 3);
  assert.equal(parsed.unsupported, 1);
  assert.deepEqual(parsed.diagnostics.map(d => d.line), [3,4,5,6]);
  assert.ok(parsed.events.every(e => e.validTimestamp));
});

test('Codex roles and event mirrors remain explicit, with unsupported shapes counted', () => {
  const rows = [
    { type: 'event_msg', payload: { type: 'agent_message', message: 'same message' } },
    codex({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'same message' }] }),
    codex({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'policy' }] }),
    codex({ type: 'reasoning', summary: [{ text: 'not supported' }] }),
    codex({ type: 'custom_tool_call', name: 'future' }),
  ];
  const parsed = parseTrace(jsonl(rows));
  assert.deepEqual(parsed.events.map(e => e.kind), ['assistant','assistant','developer']);
  assert.equal(parsed.unsupported, 2);
});

test('tool result linking is bounded by format and unique id, even before a call', () => {
  const parsed = parseTrace(jsonl([
    codex({ type: 'function_call_output', call_id: 'x', output: 'before' }),
    codex({ type: 'function_call', call_id: 'x', name: 'CodexTool', arguments: '{}' }),
    claude('assistant', [{ type: 'tool_use', id: 'x', name: 'ClaudeTool', input: {} }]),
    claude('user', [{ type: 'tool_result', tool_use_id: 'x', content: 'after' }]),
    codex({ type: 'function_call_output', call_id: 'missing', output: 'orphan' }),
  ]));
  assert.equal(parsed.events[0].tool, 'CodexTool');
  assert.equal(parsed.events[3].tool, 'ClaudeTool');
  assert.equal(parsed.events[4].callEventId, undefined);
  const duplicate = parseTrace(jsonl([
    codex({ type: 'function_call', call_id: 'x', name: 'A', arguments: '{}' }),
    codex({ type: 'function_call', call_id: 'x', name: 'B', arguments: '{}' }),
    codex({ type: 'function_call_output', call_id: 'x', output: 'ambiguous' }),
  ]));
  assert.equal(duplicate.events[2].tool, undefined);
});

test('only explicit result failure flags mark failure; prose cannot prove an outcome', () => {
  const parsed = parseTrace(jsonl([
    codex({ type: 'function_call_output', output: 'Error! failed test, exit 1' }),
    codex({ type: 'function_call_output', output: 'stopped', status: 'failed' }),
    claude('user', [{ type: 'tool_result', content: 'false string', is_error: 'true' }]),
  ]));
  assert.deepEqual(parsed.events.map(e => e.failed), [undefined,undefined,false]);
});

test('search combines kind with case-insensitive content, tool and id matching', () => {
  const events = parseTrace(EXAMPLE).events;
  assert.equal(matchingEvents(events, 'DEMO-1', 'tool result').length, 1);
  assert.equal(matchingEvents(events, 'READ', 'tool call').length, 1);
  assert.equal(matchingEvents(events, '<unknown>').length, 0);
});

test('file byte bounds include multibyte text and line bounds include a trailing newline', () => {
  assert.throws(() => parseTrace('x'.repeat(MAX_BYTES + 1)), /64 MiB/);
  assert.throws(() => parseTrace('é'.repeat(MAX_BYTES / 2 + 1)), /64 MiB/);
  assert.equal(parseTrace('{}\n'.repeat(MAX_LINES)).records, MAX_LINES);
  assert.throws(() => parseTrace('{}\n'.repeat(MAX_LINES + 1)), /250,000-line/);
  assert.throws(() => parseTrace(null), /UTF-8/);
});

test('event expansion is bounded independently of source lines', () => {
  const row = claude('assistant', Array.from({ length: 100000 }, (_, i) => ({ type: 'tool_use', name: 'A', id: String(i) })));
  assert.throws(() => parseTrace(jsonl([row, row, row])), /250,000-event/);
});

test('empty traces and non-text content cannot fabricate events or success', () => {
  assert.equal(parseTrace('').events.length, 0);
  const parsed = parseTrace(jsonl([claude('assistant', [{ type: 'image', source: {} }]), {}, { type: 'response_item', payload: { type: 'message', role: 'unexpected', content: 'value' } }]));
  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.unsupported, 3);
});

test('input markup stays data; the shipped viewer has no content-to-HTML or outbound path', () => {
  const markup = '<b>example markup</b>';
  assert.equal(parseTrace(jsonl([claude('user', markup)])).events[0].text, markup);
  const viewer = readFileSync('site/assets/trace-replay.mjs', 'utf8');
  for (const file of ['trace-replay', 'trace-worker', 'trace-parser']) {
    assert.doesNotMatch(readFileSync(`site/assets/${file}.mjs`, 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML|\beval\s*\(|\bimport\s*\(|\bfetch\s*\(|XMLHttpRequest|EventSource|WebTransport|importScripts|sendBeacon|localStorage|sessionStorage|indexedDB|WebSocket/, file);
  }
  // Only a worker started from a blob address inherits the page's connection policy.
  assert.equal(viewer.match(/new Worker\(/g).length, 1);
  assert.match(viewer, /createObjectURL\(new Blob\(\[code\][^]*new Worker\(address, \{ type: 'module' \}\)/);
  assert.match(viewer, /node\.textContent = text/);
  assert.match(viewer, /version !== loadVersion/);
  const page = readFileSync('site/projects/agent-trace-replay/index.html', 'utf8');
  assert.match(page, /connect-src 'none'/);
  assert.match(page, /script-src 'self';/);
  assert.match(page, /worker-src 'self' blob:;/);
  assert.match(page, /id="trace-clear" type="button"/);
});


test('Claude interleaved blocks preserve their recorded order and block references', () => {
  const parsed = parseTrace(jsonl([claude('assistant', [
    {type:'tool_use', name:'A', id:'a'}, {type:'text', text:'between'},
    {type:'tool_use', name:'B', id:'b'}, {type:'text', text:'after'},
  ])]));
  assert.deepEqual(parsed.events.map(e => [e.kind,e.block]), [['tool call',1],['assistant',2],['tool call',3],['assistant',4]]);
});

// A small stand-in for the page: enough DOM for the viewer, no layout.
class Element {
  constructor(){this.children=[];this.value='';this.listeners={};this.attributes={};this._text='';this.style={};this.scrollTop=0;this.clientHeight=600;this.hidden=false;this.disabled=false;}
  set textContent(value){this._text=value;this.children=[];}
  get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}
  append(...nodes){for(const node of nodes)this.insertBefore(node,null);}
  insertBefore(node,before){node.remove();node.parent=this;this.children.splice(before?this.children.indexOf(before):this.children.length,0,node);}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(c=>c!==this);this.parent=null;}
  replaceChildren(...nodes){this._text='';for(const child of this.children)child.parent=null;this.children=[];this.append(...nodes);}
  setAttribute(key,value){this.attributes[key]=value;}
  removeAttribute(key){delete this.attributes[key];}
  addEventListener(key,handler){this.listeners[key]=handler;}
  focus(){Element.active=this;}
  emit(key,event={}){return this.listeners[key]({preventDefault(){},...event});}
}
function mountFake(open,defaultView){
  Element.active=null;
  const nodes=new Map();
  const document={defaultView,createElement:()=>new Element(),getElementById:id=>{
    if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id);
  },get activeElement(){return Element.active;}};
  mountTraceViewer(document,open);
  return id=>document.getElementById(id);
}
const until=async(check,what)=>{
  for(let i=0;i<2000;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,5));}
  assert.fail('Timed out: '+what);
};
const choose=(get,file)=>get('trace-file').emit('change',{target:{files:[file]}});
const options=get=>get('trace-events').children[0].children[0].children;
const selectedOption=get=>options(get).filter(o=>o.attributes['aria-selected']==='true');

test('clear, failed loads and cancelled reads remove old content from the DOM', async () => {
  const get=mountFake();
  const shown=text=>until(()=>get('trace-detail').textContent.includes(text),text);
  const status=pattern=>until(()=>pattern.test(get('trace-status').textContent),pattern);
  const empty=()=>{
    assert.equal(get('trace-workbench').hidden,true);
    for(const id of ['trace-detail','trace-events','trace-position','trace-summary','trace-window'])assert.equal(get(id).textContent,'',id);
  };
  get('trace-example').emit('click');
  await shown('synthetic-example');
  assert.equal(options(get).length,7);
  get('trace-clear').emit('click');
  empty();
  get('trace-example').emit('click');
  await shown('synthetic-example');
  choose(get,{size:MAX_BYTES+1,name:'large',slice:()=>{throw new Error('must not read');}});
  empty();
  assert.match(get('trace-status').textContent,/64 MiB/);
  const bytes=new TextEncoder().encode(jsonl([claude('user','valid')]));
  bytes[bytes.indexOf('v'.charCodeAt(0))]=0xff;
  choose(get,new File([bytes],'invalid.jsonl'));
  await status(/not valid UTF-8/);
  empty();
  // A file cut off inside a character is not valid UTF-8 either.
  choose(get,new File([new TextEncoder().encode(EXAMPLE),new Uint8Array([0xe2,0x82])],'cut.jsonl'));
  await status(/not valid UTF-8/);
  empty();
  choose(get,new File([EXAMPLE],'valid.jsonl'));
  await shown('synthetic-example');
  let finish;
  const slow={size:3*CHUNK_BYTES,name:'slow',slice:()=>({arrayBuffer:()=>new Promise(resolve=>{finish=()=>resolve(new TextEncoder().encode(EXAMPLE).buffer);})})};
  for(const [button,message] of [['trace-clear',/Cleared/],['trace-cancel',/Reading cancelled/]]){
    finish=null;
    choose(get,slow);
    await until(()=>finish,'the read to start');
    assert.equal(get('trace-progress').hidden,false);
    get(button).focus();
    get(button).emit('click');
    finish();
    await new Promise(resolve=>setTimeout(resolve,30));
    empty();
    assert.equal(get('trace-progress').hidden,true);
    assert.match(get('trace-status').textContent,message);
  }
  assert.equal(Element.active,get('trace-file'),'cancelling moves focus off the hidden Cancel button');
});

test('a trace read in pieces is the same trace, wherever the pieces are cut', async () => {
  const source='\uFEFF'+[EXAMPLE.replaceAll('\n','\r\n'),'not JSON','',JSON.stringify(claude('user','é € 😀'))].join('\r\n');
  const whole=parseTrace(source);
  assert.equal(whole.events.at(-1).text,'é € 😀');
  assert.equal(whole.malformed,1);
  for(const size of [1,7,1000]){
    const reader=createTraceReader();
    for(let i=1;i<source.length;i+=size)reader.push(source.slice(i,i+size));
    assert.deepEqual(reader.finish(),whole);
  }
  // Move a multi-byte character across the boundary between two file reads.
  for(const shift of [1,2,3]){
    const text='x'.repeat(shift)+'😀'.repeat(20000), rows=Array.from({length:20},()=>claude('user',text));
    const messages=[],trace=serveTrace(message=>messages.push(message));
    await trace.handle({type:'open',file:new Blob([jsonl(rows)])});
    assert.ok(messages.filter(m=>m.type==='progress').length>1);
    assert.equal(messages.at(-1).events,20);
    await trace.handle({type:'filter',view:1,query:text,kind:'',select:0});
    assert.equal(messages.at(-1).total,20);
  }
});

test('one long line is refused, and a carriage return at the end of a file is not a record', () => {
  assert.throws(()=>parseTrace('x'.repeat(MAX_LINE_CHARS+1)),/8 Mi-character/);
  const reader=createTraceReader();
  assert.throws(()=>{for(let i=0;i<=MAX_LINE_CHARS/CHUNK_BYTES;i++)reader.push('x'.repeat(CHUNK_BYTES));},/8 Mi-character/);
  assert.equal(parseTrace('{}\r\n\r').records,1);
});

test('a long trace draws only a window, and every way of moving reaches the whole file', async () => {
  const get=mountFake(), count=3000;
  const rows=Array.from({length:count},(_,i)=>claude('assistant','message '+i));
  rows[count-3]=claude('user',[{type:'tool_result',content:'planted',is_error:true}]);
  choose(get,new File([jsonl(rows)],'long.jsonl'));
  const list=get('trace-events'), at=text=>until(()=>get('trace-detail').textContent.includes(text)&&options(get).length>10,text);
  const key=async(name,text)=>{list.emit('keydown',{key:name});await at(text);};
  const checkWindow=index=>{
    assert.ok(options(get).length<40,`${options(get).length} rows drawn`);
    const [option,...others]=selectedOption(get);
    assert.equal(others.length,0);
    assert.equal(option.attributes['aria-posinset'],String(index+1));
    assert.equal(option.attributes['aria-setsize'],String(count));
    assert.equal(list.attributes['aria-activedescendant'],option.id);
    const order=options(get).map(o=>Number(o.attributes['aria-posinset']));
    assert.deepEqual(order,[...order].sort((a,b)=>a-b));
  };
  await at('message 0'); checkWindow(0);
  assert.equal(get('trace-previous').disabled,true);
  await key('ArrowDown','message 1'); checkWindow(1);
  await key('PageDown','message 10');
  await key('End','message '+(count-1)); checkWindow(count-1);
  assert.equal(get('trace-next').disabled,true);
  await key('Home','message 0');
  // Scrolling away keeps the selected row available to a screen reader.
  list.scrollTop=60*1500; list.emit('scroll');
  await until(()=>options(get).some(o=>o.id==='trace-row-1500'),'row 1500');
  checkWindow(0);
  get('trace-next').focus();
  list.emit('keydown',{key:'End'}); await at('message '+(count-1));
  assert.equal(Element.active,get('trace-position'),'a button that becomes disabled hands its focus on');
  get('trace-search').value='MESSAGE 2990'; get('trace-search').emit('input');
  await until(()=>get('trace-position').textContent==='Event 1 of 1 matching events','the search');
  get('trace-kind').value='tool call'; get('trace-kind').emit('change');
  await until(()=>get('trace-position').textContent==='No matching events','no match');
  assert.match(get('trace-detail').textContent,/No event selected/);
  get('trace-failure').emit('click');
  await until(()=>get('trace-detail').textContent.includes('planted'),'the failure');
  await until(()=>options(get).length>10,'rows'); checkWindow(count-3);
  assert.equal(get('trace-search').value+get('trace-kind').value,'');
  assert.match(get('trace-status').textContent,new RegExp('source line '+(count-2)));
});

test('at the event limit the list stays short enough to draw, and its scroll range covers every row', () => {
  const cap=2**25-1; // Chromium's longest element, in screen pixels.
  for(const density of [1,2,2.625,3,3.5,8])for(const view of [220,620]){
    const height=listHeight(MAX_EVENTS,density), ratio=listRatio(MAX_EVENTS,density,view);
    assert.ok(height*density<cap,`${density}x`);
    // The end of the scroll range shows the end of the last row.
    assert.ok(Math.abs((height-view)*ratio+view-MAX_EVENTS*60)<1e-3,`${density}x`);
    assert.equal(listPinned(MAX_EVENTS,density),density>1);
    if(density===1)assert.equal(ratio,1,'a 1x screen needs no mapping');
    else assert.ok(height<8.9e6,`${density}x`); // Firefox lets go of the pinned box further down.
    // One screen pixel of scrolling never skips a row.
    assert.ok(ratio/density<60);
  }
  assert.deepEqual([listHeight(0,3),listRatio(0,3,620),listPinned(0,3)],[0,1,false]);
});

test('a list too tall for the screen still shows every row, by key, by scrolling and after a zoom', async () => {
  // At this density 3,000 rows need more than the browser can draw.
  const view={devicePixelRatio:1000,addEventListener(type,handler){this[type]=handler;}}, count=3000, get=mountFake(undefined,view);
  const rows=Array.from({length:count},(_,i)=>claude('assistant','message '+i));
  rows[count-3]=claude('user',[{type:'tool_result',content:'planted',is_error:true}]);
  choose(get,new File([jsonl(rows)],'long.jsonl'));
  const list=get('trace-events'), top=index=>{
    const option=options(get).find(o=>o.id==='trace-row-'+index);
    // Rows in the pinned box count from the top of the view, others from the top of the list.
    return option&&Math.round(parseFloat(option.style.top)-(option.parent.className==='trace-pinned'?0:list.scrollTop));
  };
  const height=()=>parseFloat(list.children[0].style.height);
  const seen=(index,at)=>until(()=>top(index)===at,`row ${index} at ${at}, not ${top(index)}`);
  await seen(0,0);
  assert.equal(height(),32000);
  list.emit('keydown',{key:'End'}); await seen(count-1,540); await seen(count-2,480);
  assert.equal(list.scrollTop,height()-600);
  get('trace-previous').emit('click'); await seen(count-2,480);
  list.emit('keydown',{key:'Home'}); await seen(0,0);
  get('trace-failure').emit('click'); await seen(count-3,540);
  // The reader drags the scroll bar to the end, to the middle and back to the start.
  list.scrollTop=height()-600; list.emit('scroll'); await seen(count-1,540);
  list.scrollTop=(height()-600)/2; list.emit('scroll'); await seen(count/2,300);
  // A zoom that gives the list its full height keeps the same rows in view.
  view.devicePixelRatio=1; view.resize(); await seen(count/2,300);
  assert.equal(height(),count*60);
  view.devicePixelRatio=1000; view.resize(); await seen(count/2,300);
  assert.equal(height(),32000);
  list.scrollTop=0; list.emit('scroll'); await seen(0,0);
});

test('a row names its source line before the tool, so a long tool name cannot hide the line', async () => {
  const get=mountFake(), name='mcp__example-server-with-a-long-name__do_the_long_thing';
  choose(get,new File([jsonl([claude('user','start'),claude('assistant',[{type:'tool_use',id:'a',name,input:{}}])])],'names.jsonl'));
  await until(()=>options(get).length===2,'rows');
  assert.deepEqual(options(get).map(o=>o.textContent),['1. user line 1','2. tool call line 2 · '+name]);
});

test('a newer search replaces one that is still running', async () => {
  const messages=[],trace=serveTrace(message=>messages.push(message));
  await trace.handle({type:'open',file:new Blob([...syntheticLines(20*1024*1024)])});
  const old=trace.handle({type:'filter',view:1,query:'no such text',kind:'',select:0});
  await Promise.all([old,trace.handle({type:'filter',view:2,query:'synthetic-canary',kind:'',select:0})]);
  assert.deepEqual(messages.filter(m=>m.type==='filtered').map(m=>[m.view,m.total]),[[2,1]]);
  const before=messages.length;
  await trace.handle({type:'rows',view:1,start:0,end:5});
  assert.equal(messages.length,before,'a question about an older search gets no answer');
});

test('the page reads the file itself when no worker can start, and says so when a running one stops', async () => {
  const file=new Blob([EXAMPLE]);
  const loaded=start=>new Promise(resolve=>openTrace(file,m=>m.type==='loaded'&&resolve(m),start));
  assert.equal((await loaded(()=>{throw new Error('no workers');})).events,7);
  const broken={terminate(){},postMessage(){assert.fail('nothing may be sent before the worker is ready');}};
  const pending=loaded(()=>({worker:broken,address:'blob:none'}));
  broken.onerror({});
  assert.equal((await pending).events,7);
  const seen=[],sent=[];let stopped=0;
  const worker={terminate(){stopped++;},postMessage(m){sent.push(m);}};
  openTrace(file,m=>seen.push(m),()=>({worker,address:'blob:none'}));
  worker.onmessage({data:{type:'ready'}});
  assert.deepEqual(sent,[{type:'open',file}]);
  worker.onerror({});
  assert.equal(stopped,1);
  assert.match(seen[0].message,/not have enough free memory/);
});

test('the synthetic file is repeatable, within its size, and has one failure near its end', () => {
  const make=()=>[...syntheticLines(1024*1024)].join('');
  const source=make();
  assert.equal(source,make());
  assert.ok(Buffer.byteLength(source)<=1024*1024);
  const parsed=parseTrace(source), failed=parsed.events.filter(e=>e.failed);
  assert.equal(failed.length,1);
  assert.equal(failed[0].tool,'Read');
  assert.equal(parsed.events.length-failed[0].id,21);
});

test('the page and the document state the limits the parser enforces, and the measurements cover them', () => {
  const number=value=>value.toLocaleString('en-US'), MI=1024*1024;
  const page=readFileSync('site/projects/agent-trace-replay/index.html','utf8'), doc=readFileSync('docs/agent-trace-replay.md','utf8');
  for(const text of [page,doc])for(const limit of [`${MAX_BYTES/MI} MiB`,`${number(MAX_LINES)} lines`,`${number(MAX_EVENTS)} normalized events`,
    `${MAX_LINE_CHARS/MI} Mi characters per line`,`${MAX_EVENT_CHARS/1024} Ki characters per event`,`${MAX_TOTAL_CHARS/MI} Mi characters in total`])assert.ok(text.includes(limit),limit);
  assert.ok(page.includes(`up to ${MAX_BYTES/MI} MiB)`));
  assert.ok(MAX_BYTES>=20*MI);
  const record=JSON.parse(readFileSync('docs/agent-trace-replay-measurements.json','utf8'));
  // Every limit is close to a file that really opened.
  assert.ok(Math.max(...record.results.map(r=>r.bytes))>0.9*MAX_BYTES);
  assert.ok(Math.max(...record.results.map(r=>r.events))>0.9*MAX_EVENTS);
  assert.ok(doc.includes(`${number(Math.max(...record.results.map(r=>r.events)))}; the browser check`));
  // Each row says which screen it used, and the document says the same.
  for(const row of record.results)assert.equal(row.screenPixelsPerPagePixel,row.profile==='desktop'?1:3,row.profile);
  assert.match(doc,/390 by 844 window, a 3x screen[^.]*\. Desktop rows are a 1280 by 800 window on a 1x screen\./);
  // The page and the document say an open trace needs several times its file size.
  assert.ok(record.results.every(r=>r.addedPeakMemoryMiB.min*MI>3*r.bytes));
});

test('compact structured content and explicit depth bounds prevent indentation expansion', () => {
  let input = Array(30000).fill(0);
  for (let i=0;i<60;i++) input={nested:input};
  const parsed=parseTrace(jsonl([claude('assistant',[{type:'tool_use',name:'Example',input}])]));
  assert.ok(parsed.events[0].text.length < 70000);
  assert.deepEqual(JSON.parse(parsed.events[0].text),input);
  let formerlyAmplifying = Array(500000).fill(0);
  for(let i=0;i<1000;i++) formerlyAmplifying={nested:formerlyAmplifying};
  const boundedFile=jsonl([claude('assistant',[{type:'tool_use',name:'Example',input:formerlyAmplifying}])]);
  assert.ok(new TextEncoder().encode(boundedFile).length < MAX_BYTES);
  assert.throws(()=>parseTrace(boundedFile),/64-level nesting/);
  for(let i=0;i<10;i++)input={nested:input};
  assert.throws(()=>parseTrace(jsonl([claude('assistant',[{type:'tool_use',name:'Example',input}])])),/64-level nesting/);
});

test('normalized text and metadata bounds reject entire over-budget traces', () => {
  assert.throws(()=>parseTrace(jsonl([claude('user','x'.repeat(MAX_EVENT_CHARS+1))])),/128 Ki-character/);
  const row=claude('assistant',[{type:'tool_use',name:'n'.repeat(70000),id:'i'.repeat(70000),input:{}}]);
  assert.throws(()=>parseTrace(jsonl([row])),/128 Ki-character/);
  const repeated=claude('assistant',Array.from({length:560},()=>({type:'text',text:'a'})),{timestamp:'t'.repeat(120000)});
  assert.throws(()=>parseTrace(jsonl([repeated])),/64 Mi-character/);
  const linked=[claude('assistant',[{type:'tool_use',name:'n'.repeat(120000),id:'long'}]),
    ...Array.from({length:560},()=>claude('user',[{type:'tool_result',tool_use_id:'long',content:'value'}]))];
  assert.throws(()=>parseTrace(jsonl(linked)),/64 Mi-character/);
  assert.equal(MAX_TOTAL_CHARS,64*1024*1024);
});

test('Codex invented flags never classify an outcome; documented Claude flag does',()=>{
 const parsed=parseTrace(jsonl([
  codex({type:'function_call_output',output:'failure text',is_error:true,status:'failed'}),
  claude('user',[{type:'tool_result',content:'failed',status:'failed'}]),
  claude('user',[{type:'tool_result',content:'failed',is_error:true}]),
  {type:'result',result:'failed',is_error:true},
 ]));
 assert.deepEqual(parsed.events.map(e=>e.failed),[undefined,false,true,undefined]);
});
