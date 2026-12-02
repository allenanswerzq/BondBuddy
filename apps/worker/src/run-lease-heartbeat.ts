/** Errors that say nothing about lease ownership: the database refused, dropped or
 * restarted the connection, or the renewal lost a lock race. */
export function transientDatabaseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === 'string' && ['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN','EPIPE',
    '08000','08001','08003','08004','08006','40001','40P01','53300','57P01','57P02','57P03'].includes(code)) return true;
  return ['Connection terminated unexpectedly','Connection terminated due to connection timeout',
    'timeout exceeded when trying to connect','Query read timeout'].includes(error.message);
}

/**
 * Renews a run lease until stopped, keeping only one renewal in flight while a delivery
 * transaction holds its locks. A renewal that proves the lease is gone aborts at once.
 * With leaseMs and transient, a database error that says nothing about ownership is retried
 * every retryMs while the last confirmed lease still has at least a quarter of its length left,
 * so a short connection refusal no longer cancels an in-flight model call.
 */
export function startRunLeaseHeartbeat(options:{renew:()=>Promise<unknown>;intervalMs:number;onLost:()=>void;
  leaseMs?:number;transient?:(error:unknown)=>boolean;retryMs?:number}) {
  let stopped=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let inFlight:Promise<void>|undefined;
  // Conservative: the lease was extended no earlier than the start of the last successful renewal.
  let confirmedAt=Date.now();
  const stop=()=>{stopped=true;if(timer)clearTimeout(timer);return inFlight??Promise.resolve();};
  const schedule=(delayMs=options.intervalMs)=>{if(!stopped)timer=setTimeout(()=>{inFlight=tick();void inFlight.finally(()=>{inFlight=undefined;});},delayMs);};
  const tick=async()=>{
    if(stopped)return;
    const startedAt=Date.now();
    try{await options.renew();confirmedAt=startedAt;}
    catch(error){
      if(stopped)return;
      const retryMs=options.retryMs??Math.min(1000,options.intervalMs);
      if(options.leaseMs!==undefined&&options.transient?.(error)&&
        Date.now()+retryMs<confirmedAt+options.leaseMs*0.75){schedule(retryMs);return;}
      stop();options.onLost();return;
    }
    schedule();
  };
  schedule();
  return {stop};
}
