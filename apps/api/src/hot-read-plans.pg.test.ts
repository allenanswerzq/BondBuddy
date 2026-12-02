// PostgreSQL only: named hot-read statements and the shared run-stream state read.
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {preparedQuery} from './data.js';
import {auditCreditClient} from './billing-audit.js';
import {listProjects} from './project-list.js';
import {runStreamStates} from './stream.js';
import {isolatedTestDatabase} from './test-database.js';

const connection=await isolatedTestDatabase(undefined,'hot-read-plans');
const skip=!connection&&'BB_TEST_DATABASE_URL not set; PG16 integration not run';

test('a hot read keeps one named plan per connection and survives an added column',{skip},async()=>{
  const pool=new Pool({connectionString:connection!,max:1}),table='bb_probe_'+randomUUID().replaceAll('-','');
  try{
    await pool.query(`CREATE TABLE ${table}(id int PRIMARY KEY,label text)`);
    await pool.query(`INSERT INTO ${table} VALUES(1,'a'),(2,'b')`);
    const sql=`SELECT * FROM ${table} WHERE id=$1`;
    for(const id of [1,2,1])assert.equal((await preparedQuery(pool,sql,[id])).rows[0].id,id);
    const named=(await pool.query('SELECT count(*)::int n FROM pg_prepared_statements WHERE statement=$1',[sql])).rows[0].n;
    assert.equal(named,1,'repeated calls reuse one server-side statement');
    await pool.query(`ALTER TABLE ${table} ADD COLUMN extra int NOT NULL DEFAULT 7`);
    const after=(await preparedQuery(pool,sql,[2])).rows[0];
    assert.deepEqual(after,{id:2,label:'b',extra:7},'a migration that changes SELECT * still answers');
    assert.equal((await preparedQuery(pool,sql,[1])).rows[0].extra,7);
  }finally{await pool.query(`DROP TABLE IF EXISTS ${table}`).catch(()=>{});await pool.end();}
});

test('open run streams share one owner-scoped state read',{skip},async()=>{
  const pool=new Pool({connectionString:connection!,max:1}),id=randomUUID().slice(0,8),owner='rs-a-'+id,other='rs-b-'+id;
  let queries=0;const query=pool.query.bind(pool);
  (pool as any).query=(...args:any[])=>{queries++;return (query as any)(...args);};
  try{
    for(const user of [owner,other])await query('INSERT INTO bb_users(id,username) VALUES($1,$2)',[user,user.replaceAll('-','_')]);
    for(const [project,deleted] of [['live-'+id,false],['gone-'+id,true]] as const){
      // bb_project_latest_input_fk is deferred: the project and its first revision commit together.
      await query('BEGIN');
      await query("INSERT INTO bb_projects(id,owner_user_id,name,kind,latest_input_revision,deleted_at) VALUES($1,$2,'Synthetic','update',1,CASE WHEN $3 THEN now() END)",[project,owner,deleted]);
      await query("INSERT INTO bb_input_revisions(project_id,revision,owner_user_id,draft_revision,input_hash,manifest,material_versions,requirement_message_ids) VALUES($1,1,$2,1,repeat('a',64),'{}','[]','[]')",[project,owner]);
      await query("INSERT INTO bb_runs(id,owner_user_id,project_id,input_revision,input_hash,execution_request_id,task_kind,request_hash,state,stage,event_cursor) VALUES($1,$2,$1,1,repeat('a',64),$1,'update',repeat('b',64),'running','authoring',4)",[project,owner]);
      await query('COMMIT');
    }
    const read=runStreamStates(()=>pool,5);queries=0;
    const [mine,again,foreign,deleted]=await Promise.all([read(owner,'live-'+id),read(owner,'live-'+id),read(other,'live-'+id),read(owner,'gone-'+id)]);
    assert.equal(queries,1,'concurrent stream checks share one query');
    assert.equal(mine?.state,'running');assert.equal(mine?.event_cursor,4);assert.equal(again?.id,'live-'+id);
    assert.equal(foreign,undefined,'another owner cannot read the run');
    assert.equal(deleted,undefined,'a deleted project hides its runs like run()');
  }finally{await pool.end();}
});

// These lookups run on every dashboard load and in the minute-by-minute billing audit. A full read of
// any of these tables makes each call cost grow with every customer's history (the audit grows with
// reservations x events), so the production SQL must reach them through an index condition.
const historyTables=['bb_credit_events','bb_prospectus_selection','bb_review_artifacts'];
// A condition only on a later index column still walks the whole index, so the leading column must be bound.
function fullReads(node:any,leading:Map<string,string>,found:string[]=[]){
  const relation=node['Relation Name'],type=node['Node Type'],condition=String(node['Index Cond']??'');
  if(historyTables.includes(relation)&&(type==='Seq Scan'||(/^Index (Only )?Scan$/.test(type)&&!condition.includes('('+leading.get(node['Index Name'])+' = '))))
    found.push(relation+' '+type+(node['Index Name']?' '+node['Index Name']:''));
  for(const child of node.Plans??[])fullReads(child,leading,found);
  return found;
}
async function captured(run:(db:any)=>Promise<unknown>){
  const statements:string[]=[];
  const capture={query:async(text:any)=>{statements.push(typeof text==='string'?text:text.text);return{rows:[],rowCount:0};}};
  await run(capture);
  return statements;
}

test('dashboard and billing audit reach history tables through indexes',{skip},async()=>{
  const pool=new Pool({connectionString:connection!,max:1});
  try{
    const statements=[...await captured(db=>listProjects(db,'synthetic-owner',{} as any)),...await captured(db=>auditCreditClient(db))];
    const leading=new Map<string,string>((await pool.query(`SELECT c.relname,a.attname FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0] WHERE i.indrelid=ANY($1::regclass[])`,[historyTables])).rows.map(r=>[r.relname,r.attname]));
    const checked=new Set<string>();
    await pool.query('BEGIN');await pool.query('SET LOCAL enable_seqscan=off');
    for(const sql of statements){
      const plan=(await pool.query('EXPLAIN (GENERIC_PLAN, FORMAT JSON) '+sql)).rows[0]['QUERY PLAN'][0].Plan;
      for(const table of historyTables)if(sql.includes(table))checked.add(table);
      assert.deepEqual(fullReads(plan,leading),[],sql.replace(/\s+/g,' ').slice(0,120));
    }
    assert.deepEqual([...checked].sort(),historyTables,'the captured statements cover every history table');
  }finally{await pool.query('ROLLBACK').catch(()=>{});await pool.end();}
});
