import {Pool,type PoolClient,type PoolConfig} from 'pg';

/** Postgres refused a new session because every server slot is taken, or it is still starting. */
const ADMISSION_CODES=new Set(['53300','57P03']);
export function connectionRefusedForCapacity(error:unknown):boolean{
  return error instanceof Error&&ADMISSION_CODES.has(String((error as {code?:unknown}).code));
}

type ConnectCallback=(err:Error|undefined,client:PoolClient|undefined,done:(release?:unknown)=>void)=>void;
export type AdmissionPoolConfig=PoolConfig&{admissionWaitMs?:number};

/**
 * A pg Pool that waits for a server slot instead of failing at once when Postgres answers
 * "too many clients" (53300). Several processes share one max_connections budget; a burst in one
 * of them used to surface as a failed request, a consumed run attempt, or a lost run lease.
 * The wait backs off from 50 ms to 500 ms with jitter and stops at admissionWaitMs (default 10 s),
 * or sooner at connectionTimeoutMillis when that is set. Every other error is returned unchanged.
 */
export class AdmissionPool extends Pool{
  readonly admissionWaitMs:number;
  constructor(config:AdmissionPoolConfig={}){
    const {admissionWaitMs,...rest}=config;
    super(rest);
    this.admissionWaitMs=admissionWaitMs??10000;
  }
  override connect():Promise<PoolClient>;
  override connect(callback:ConnectCallback):void;
  override connect(callback?:ConnectCallback):Promise<PoolClient>|void{
    const admitted=this.admit();
    if(!callback)return admitted;
    admitted.then(client=>callback(undefined,client,release=>client.release(release as Error|boolean|undefined)),
      error=>callback(error as Error,undefined,()=>{}));
  }
  private async admit():Promise<PoolClient>{
    const timeout=this.options.connectionTimeoutMillis;
    const deadline=Date.now()+(timeout?Math.min(timeout,this.admissionWaitMs):this.admissionWaitMs);
    for(let delay=50;;delay=Math.min(500,delay*2)){
      try{return await super.connect();}
      catch(error){
        const wait=Math.round(delay*(0.5+Math.random()/2));
        if(!connectionRefusedForCapacity(error)||this.ending||Date.now()+wait>=deadline)throw error;
        await new Promise(resolve=>setTimeout(resolve,wait));
      }
    }
  }
}
