import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTrace, matchingEvents, MAX_BYTES, MAX_LINES, MAX_EVENT_CHARS, MAX_TOTAL_CHARS, EXAMPLE } from '../site/assets/trace-parser.mjs';
import { mountTraceViewer } from '../site/assets/trace-replay.mjs';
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
  assert.throws(() => parseTrace('x'.repeat(MAX_BYTES + 1)), /2 MiB/);
  assert.throws(() => parseTrace('é'.repeat(MAX_BYTES / 2 + 1)), /2 MiB/);
  assert.equal(parseTrace('{}\n'.repeat(MAX_LINES)).records, MAX_LINES);
  assert.throws(() => parseTrace('{}\n'.repeat(MAX_LINES + 1)), /10,000-line/);
  assert.throws(() => parseTrace(null), /UTF-8/);
});

test('event expansion is bounded independently of source lines', () => {
  const row = claude('assistant', Array.from({ length: 20001 }, (_, i) => ({ type: 'tool_use', name: 'A', id: String(i) })));
  assert.throws(() => parseTrace(JSON.stringify(row)), /20,000-event/);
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
  assert.doesNotMatch(viewer, /innerHTML|outerHTML|insertAdjacentHTML|\beval\s*\(|\bfetch\s*\(|sendBeacon|localStorage|sessionStorage|indexedDB|WebSocket/);
  assert.match(viewer, /node\.textContent = text/);
  assert.match(viewer, /version !== loadVersion/);
  const page = readFileSync('site/projects/agent-trace-replay/index.html', 'utf8');
  assert.match(page, /connect-src 'none'/);
  assert.match(page, /script-src 'self'/);
  assert.match(page, /id="trace-clear" type="button"/);
});


test('Claude interleaved blocks preserve their recorded order and block references', () => {
  const parsed = parseTrace(jsonl([claude('assistant', [
    {type:'tool_use', name:'A', id:'a'}, {type:'text', text:'between'},
    {type:'tool_use', name:'B', id:'b'}, {type:'text', text:'after'},
  ])]));
  assert.deepEqual(parsed.events.map(e => [e.kind,e.block]), [['tool call',1],['assistant',2],['tool call',3],['assistant',4]]);
});

test('clear, failed loads and cancelled reads remove old content from the DOM', async () => {
  class Element {
    constructor(){this.children=[];this.value='';this.listeners={};this.attributes={};this._text='';}
    set textContent(value){this._text=value;this.children=[];}
    get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}
    append(...nodes){this.children.push(...nodes);}
    replaceChildren(...nodes){this._text='';this.children=[...nodes];}
    setAttribute(key,value){this.attributes[key]=value;}
    addEventListener(key,handler){this.listeners[key]=handler;}
    focus(){}
    emit(key,event={}){return this.listeners[key](event);}
  }
  const nodes=new Map();
  const document={createElement:()=>new Element(),getElementById:id=>{
    if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id);
  }};
  const get=id=>document.getElementById(id);
    mountTraceViewer(document);
    get('trace-example').emit('click');
    assert.match(get('trace-detail').textContent,/synthetic-example/);
    get('trace-clear').emit('click');
    assert.equal(get('trace-detail').textContent,'');
    assert.equal(get('trace-events').textContent,'');
    assert.equal(get('trace-position').textContent,'');
    assert.equal(get('trace-workbench').hidden,true);
    get('trace-example').emit('click');
    await get('trace-file').emit('change',{target:{files:[{size:MAX_BYTES+1,name:'large',arrayBuffer:()=>{throw new Error('must not read');}}]}});
    assert.equal(get('trace-detail').textContent,'');
    assert.match(get('trace-status').textContent,/2 MiB/);
    const bytes=new TextEncoder().encode(jsonl([claude('user','valid')]));
    bytes[bytes.indexOf('v'.charCodeAt(0))]=0xff;
    const invalidFile=new File([bytes],'invalid.jsonl');
    assert.match(await invalidFile.text(),/\ufffd/);
    await get('trace-file').emit('change',{target:{files:[invalidFile]}});
    assert.match(get('trace-status').textContent,/not valid UTF-8/);
    assert.equal(get('trace-workbench').hidden,true);
    assert.equal(get('trace-detail').textContent,'');
    const valid=new TextEncoder().encode(EXAMPLE);
    await get('trace-file').emit('change',{target:{files:[{size:valid.length,name:'valid.jsonl',arrayBuffer:async()=>valid.buffer}]}});
    assert.match(get('trace-detail').textContent,/synthetic-example/);
    let finish;
    const pending=get('trace-file').emit('change',{target:{files:[{size:valid.length,name:'cancelled',
      arrayBuffer:()=>new Promise(resolve=>{finish=()=>resolve(valid.buffer);}),
      text:()=>new Promise(resolve=>{finish=()=>resolve(EXAMPLE);})}]}});
    get('trace-clear').emit('click');
    finish();await pending;
    assert.equal(get('trace-workbench').hidden,true);
    assert.equal(get('trace-detail').textContent,'');
    assert.match(get('trace-status').textContent,/Cleared/);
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
  const repeated=claude('assistant',Array.from({length:18},()=>({type:'text',text:'a'})),{timestamp:'t'.repeat(120000)});
  assert.throws(()=>parseTrace(jsonl([repeated])),/2 Mi-character/);
  const linked=[claude('assistant',[{type:'tool_use',name:'n'.repeat(120000),id:'long'}]),
    ...Array.from({length:18},()=>claude('user',[{type:'tool_result',tool_use_id:'long',content:'value'}]))];
  assert.throws(()=>parseTrace(jsonl(linked)),/2 Mi-character/);
  assert.equal(MAX_TOTAL_CHARS,2*1024*1024);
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
