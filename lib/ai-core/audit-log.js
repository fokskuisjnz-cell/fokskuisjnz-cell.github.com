const SECRET_KEY = /password|secret|api.?key|token|credential|identity.?proof|session|approval.?proof/i;
const canonical = (v) => {
  if(Array.isArray(v)) return v.map(canonical);
  if(v && typeof v==="object") return Object.fromEntries(Object.keys(v).sort().map(k=>[k,SECRET_KEY.test(k)?"[REDACTED]":canonical(v[k])]));
  if(typeof v==="string" && /^(?:Bearer\s+|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})/.test(v)) return "[REDACTED]";
  return v;
};
const stable = (v) => JSON.stringify(canonical(v));
async function digest(value) {
  if(!globalThis.crypto?.subtle) throw new Error("WebCrypto SHA-256 unavailable");
  const hash=await globalThis.crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map(x=>x.toString(16).padStart(2,"0")).join("");
}
/** In-memory append-only mock ledger; tamper-evident, not immutable against process compromise. */
export function createMockAuditStorage() {
  const events=[];
  return Object.freeze({
    kind:"mock",
    append(event) {
      if(event.sequence!==events.length+1) throw new Error("audit_sequence_conflict");
      if(event.previousHash!==(events.length?events.at(-1).hash:"GENESIS")) throw new Error("audit_chain_conflict");
      events.push(JSON.parse(JSON.stringify(event)));
      return JSON.parse(JSON.stringify(event));
    },
    list() { return events.map(e=>JSON.parse(JSON.stringify(e))); },
  });
}
export function createAuditLog({storage,clock=()=>Date.now()}={}) {
  if(!storage||typeof storage.append!=="function"||typeof storage.list!=="function") throw new TypeError("Audit storage adapter required");
  if(typeof clock!=="function") throw new TypeError("Audit clock required");
  let tail=Promise.resolve();
  async function append(input) {
    const task=tail.then(async()=>{
      if(!input||typeof input.type!=="string"||input.type.length>80) throw new TypeError("Invalid audit event");
      const existing=storage.list(), previousHash=existing.length?existing.at(-1).hash:"GENESIS";
      const body=canonical({sequence:existing.length+1,timestamp:clock(),type:input.type,
        actorId:typeof input.actorId==="string"?input.actorId:null,
        jobId:typeof input.jobId==="string"?input.jobId:null,
        action:typeof input.action==="string"?input.action:null,
        resourceType:typeof input.resourceType==="string"?input.resourceType:null,
        resourceId:typeof input.resourceId==="string"?input.resourceId:null,
        taskId:typeof input.taskId==="string"?input.taskId:null,
        decision:typeof input.decision==="string"?input.decision:null,
        details:input.details&&typeof input.details==="object"?input.details:{},
      });
      const hash=await digest(previousHash+"\n"+stable({...body,previousHash}));
      return storage.append({...body,previousHash,hash});
    });
    tail=task.catch(()=>{});
    return task;
  }
  async function verify() {
    const events=storage.list(); let previous="GENESIS";
    for(let i=0;i<events.length;i++) {
      const {hash,...event}=events[i];
      if(event.sequence!==i+1||event.previousHash!==previous) return Object.freeze({valid:false,index:i+1,reason:"chain_link_mismatch"});
      if(await digest(previous+"\n"+stable(event))!==hash) return Object.freeze({valid:false,index:i+1,reason:"event_hash_mismatch"});
      previous=hash;
    }
    return Object.freeze({valid:true,count:events.length,head:previous});
  }
  return Object.freeze({append,verify,list:()=>storage.list()});
}
