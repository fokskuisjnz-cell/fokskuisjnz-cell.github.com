import { createPlan } from "./planner.js";
import { isTrustedAuditAdapter } from "./audit-log.js";
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_TOOL = /^[a-z][a-z0-9._-]{0,63}$/;
const plain = (v) => !!v && typeof v === "object" && !Array.isArray(v) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));
const snapshot = (j) => Object.freeze({ jobId:j.jobId,status:j.status,currentStep:j.currentStep,
  completedSteps:Object.freeze([...j.done]),results:Object.freeze({...j.results}),
  error:j.error,pendingApprovalStep:j.pending,approvalRequest:j.approvalRequest?{...j.approvalRequest}:null });
function normalize(plan) {
  if (!plain(plan) || typeof plan.planId !== "string" || !SAFE_ID.test(plan.planId) || !Array.isArray(plan.steps))
    throw new TypeError("A validated plan with stable planId is required");
  return createPlan({planId:plan.planId,goal:plan.goal,steps:plan.steps.map(s=>({
    id:s.id,title:s.title,tool:s.tool,input:s.input,dependsOn:s.dependsOn,requiresApproval:s.approvalHint===true
  }))});
}
export function createExecutor({toolRegistry,permissionEngine,handlers,resolveAuthorization,approvalEngine,auditLog,mode="execution"}={}) {
  if(!["execution","test"].includes(mode)) throw new TypeError("Executor mode must be execution or test");
  if(mode==="execution" && (!isTrustedAuditAdapter(auditLog) || typeof auditLog.assertReady!=="function"))
    throw new TypeError("Execution Mode requires a Trusted Audit Adapter");
  if(mode==="test" && auditLog && typeof auditLog.append!=="function")
    throw new TypeError("Test Audit Log must expose append");
  const assertAuditReady=async()=>{if(mode==="execution") await auditLog.assertReady();};
  if (!toolRegistry || typeof toolRegistry.getTool!=="function" || typeof toolRegistry.validateToolInput!=="function")
    throw new TypeError("Trusted Tool Registry required");
  if (!permissionEngine || typeof permissionEngine.authorize!=="function")
    throw new TypeError("Trusted Permission Engine required");
  if (!(handlers instanceof Map) || [...handlers].some(([n,h])=>!SAFE_TOOL.test(n)||typeof h!=="function"))
    throw new TypeError("Server-owned handler Map required");
  if (typeof resolveAuthorization!=="function") throw new TypeError("Trusted resource authorization resolver required");
  if (approvalEngine && typeof approvalEngine.requestApproval!=="function") throw new TypeError("Trusted Approval Engine required");
  if (auditLog && typeof auditLog.append!=="function") throw new TypeError("Trusted Audit Log required");
  const audit=async(event)=>{if(auditLog) await auditLog.append(event);};
  // Snapshot the trusted handler allowlist; later caller mutation cannot swap handlers.
  const handlerMap=new Map(handlers);
  const jobs=new Map();
  async function run(j) {
    if(j.running) return snapshot(j);
    if(["completed","failed","denied","cancelled","paused","uncertain"].includes(j.status)) return snapshot(j);
    j.running=true;
    try {
      while(j.next<j.plan.steps.length) {
        const s=j.plan.steps[j.next];
        if(s.dependsOn.some(id=>!j.done.includes(id))) {j.status="failed";j.error="dependency_not_completed";return snapshot(j);}
        let tool,input,auth;
        try {
          tool=toolRegistry.getTool(s.tool);
          if(!tool) {j.status="denied";j.error="tool_not_allowlisted";try{await audit({type:"tool.call.denied",jobId:j.jobId,taskId:`${j.jobId}:${s.id}`,decision:"deny",details:{tool:s.tool,reason:j.error}});}catch{}return snapshot(j);}
          input=toolRegistry.validateToolInput(s.tool,s.input);
          if(!handlerMap.has(s.tool)) {j.status="denied";j.error="handler_not_registered";try{await audit({type:"tool.call.denied",jobId:j.jobId,taskId:`${j.jobId}:${s.id}`,decision:"deny",details:{tool:s.tool,reason:j.error}});}catch{}return snapshot(j);}
          auth=await resolveAuthorization(Object.freeze({tool,input,jobId:j.jobId,stepId:s.id,taskId:`${j.jobId}:${s.id}`}));
          if(!plain(auth)||!["read","write","delete","execute"].includes(auth.action)||!plain(auth.resource)||
             typeof auth.resource.type!=="string"||typeof auth.resource.id!=="string") {
            j.status="denied";j.error="invalid_authorization_context";return snapshot(j);
          }
        } catch(e) {j.status="denied";j.error=e instanceof Error?e.message:"tool_validation_failed";try{await audit({type:"tool.call.denied",jobId:j.jobId,taskId:`${j.jobId}:${s.id}`,decision:"deny",details:{tool:s.tool,reason:j.error}});}catch{}return snapshot(j);}
        let d;
        try {d=await permissionEngine.authorize({identityProof:j.identityProof,action:auth.action,
          resource:auth.resource,jobId:j.jobId,taskId:`${j.jobId}:${s.id}`,...(j.approvalProof?{approvalProof:j.approvalProof}:{})});}
        catch {j.status="failed";j.error="permission_engine_error";return snapshot(j);}
        j.approvalProof=null;
        try { await audit({type:"permission.decision",actorId:d?.actorId,jobId:j.jobId,action:auth.action,resourceType:auth.resource.type,resourceId:auth.resource.id,taskId:`${j.jobId}:${s.id}`,decision:d?.decision||"deny",details:{reason:d?.reason||"invalid_decision"}}); } catch { j.status="failed";j.error="audit_unavailable";return snapshot(j); }
        if(d?.decision==="approval_required"){
          try { j.approvalRequest=approvalEngine?await approvalEngine.requestApproval({actorId:d.actorId,jobId:j.jobId,action:auth.action,resourceType:auth.resource.type,resourceId:auth.resource.id,taskId:`${j.jobId}:${s.id}`}):null; } catch {j.status="failed";j.error="approval_request_failed";return snapshot(j);}
          j.status="paused";j.pending=s.id;
          try { await audit({type:"approval.requested",actorId:d.actorId,jobId:j.jobId,action:auth.action,resourceType:auth.resource.type,resourceId:auth.resource.id,taskId:`${j.jobId}:${s.id}`,decision:"pending",details:{approvalId:j.approvalRequest?.approvalId||null}}); } catch {j.status="failed";j.error="audit_unavailable";return snapshot(j);}
          return snapshot(j);
        }
        if(d?.decision!=="allow"||d.permission!==tool.permission||d.riskLevel!==tool.riskLevel||
          d.action!==auth.action||d.resource?.type!==auth.resource.type||d.resource?.id!==auth.resource.id) {
          j.status="denied";j.error="permission_denied_or_policy_mismatch";try{await audit({type:"tool.call.denied",actorId:d?.actorId,jobId:j.jobId,action:auth.action,resourceType:auth.resource.type,resourceId:auth.resource.id,taskId:`${j.jobId}:${s.id}`,decision:"deny",details:{tool:s.tool,reason:j.error}});}catch{}return snapshot(j);
        }
        j.status="running";j.currentStep=s.id;j.inFlight=s.id;
        try { await audit({type:"tool.call.started",actorId:d.actorId,jobId:j.jobId,action:auth.action,resourceType:d.resource.type,resourceId:d.resource.id,taskId:`${j.jobId}:${s.id}`,decision:"allow",details:{tool:s.tool}}); } catch {j.inFlight=null;j.status="failed";j.error="audit_unavailable";return snapshot(j);}
        try {
          const result=await handlerMap.get(s.tool)(input,Object.freeze({jobId:j.jobId,stepId:s.id,actorId:d.actorId,resource:d.resource,idempotencyKey:`${j.idempotencyKey}:${s.id}`}));
          j.results[s.id]=result===undefined?null:result;j.done.push(s.id);j.inFlight=null;j.next++;j.currentStep=null;
          try { await audit({type:"tool.call.completed",actorId:d.actorId,jobId:j.jobId,action:auth.action,resourceType:d.resource.type,resourceId:d.resource.id,taskId:`${j.jobId}:${s.id}`,decision:"completed",details:{tool:s.tool}}); } catch {j.status="uncertain";j.error="side_effect_succeeded_audit_failed";j.currentStep=s.id;j.inFlight=s.id;return snapshot(j);}
        } catch(e) {j.inFlight=null;j.status="failed";j.error=e instanceof Error?e.message:"handler_execution_failed";try{await audit({type:"tool.call.failed",actorId:d.actorId,jobId:j.jobId,action:auth.action,resourceType:d.resource.type,resourceId:d.resource.id,taskId:`${j.jobId}:${s.id}`,decision:"failed",details:{tool:s.tool,error:j.error}});}catch{}return snapshot(j);}
      }
      j.status="completed";return snapshot(j);
    } finally {j.running=false;}
  }
  async function execute(plan,context={}) {
    if(mode==="execution") {
      try { await assertAuditReady(); }
      catch { return Object.freeze({jobId:plan?.planId||null,status:"failed",currentStep:null,completedSteps:Object.freeze([]),results:Object.freeze({}),error:"trusted_audit_unavailable",pendingApprovalStep:null,approvalRequest:null}); }
    }
    const p=normalize(plan);
    if(!plain(context)||typeof context.identityProof!=="string"||!context.identityProof||context.identityProof.length>4096)
      throw new TypeError("Valid identityProof required");
    const idempotencyKey = context.idempotencyKey === undefined ? p.planId : context.idempotencyKey;
    if (typeof idempotencyKey !== "string" || !SAFE_ID.test(idempotencyKey))
      throw new TypeError("Valid idempotencyKey required");
    const fp=JSON.stringify({goal:p.goal,steps:p.steps}),old=jobs.get(p.planId);
    if(old){if(old.fingerprint!==fp)throw new Error("Duplicate job id with different plan content");return snapshot(old);}
    const j={jobId:p.planId,fingerprint:fp,plan:p,identityProof:context.identityProof,idempotencyKey,approvalProof:null,
      status:"queued",currentStep:null,pending:null,next:0,done:[],results:Object.create(null),error:null,inFlight:null,running:false};
    jobs.set(j.jobId,j);return run(j);
  }
  async function restore(id,{plan,checkpoint,identityProof,idempotencyKey=id}={}) {
    if(mode==="execution") await assertAuditReady();
    if(typeof id!=="string"||!SAFE_ID.test(id)||!plain(checkpoint)||checkpoint.status!=="paused"||
      typeof checkpoint.pendingApprovalStep!=="string"||!SAFE_ID.test(checkpoint.pendingApprovalStep))
      throw new TypeError("Valid paused Executor checkpoint required");
    if(typeof identityProof!=="string"||!identityProof||identityProof.length>4096)
      throw new TypeError("Fresh identityProof required to restore Executor state");
    if(typeof idempotencyKey!=="string"||!SAFE_ID.test(idempotencyKey))
      throw new TypeError("Valid idempotencyKey required");
    const p=normalize({...plan,planId:id});
    const done=Array.isArray(checkpoint.completedSteps)?[...checkpoint.completedSteps]:[];
    const ids=p.steps.map(step=>step.id);
    if(new Set(done).size!==done.length||done.some((stepId,index)=>ids.indexOf(stepId)<0||
      (index>0&&ids.indexOf(stepId)<=ids.indexOf(done[index-1]))))
      throw new Error("executor_checkpoint_invalid");
    const pendingIndex=p.steps.findIndex(step=>step.id===checkpoint.pendingApprovalStep);
    if(pendingIndex<0||done.includes(checkpoint.pendingApprovalStep)||
      p.steps.slice(0,pendingIndex).some(step=>!done.includes(step.id)))
      throw new Error("executor_checkpoint_dependency_mismatch");
    const fp=JSON.stringify({goal:p.goal,steps:p.steps});
    const existing=jobs.get(id);
    if(existing) {
      if(existing.fingerprint!==fp) throw new Error("executor_checkpoint_conflict");
      return snapshot(existing);
    }
    const j={jobId:id,fingerprint:fp,plan:p,identityProof,idempotencyKey,approvalProof:null,
      status:"paused",currentStep:checkpoint.pendingApprovalStep,pending:checkpoint.pendingApprovalStep,
      next:pendingIndex,done,results:plain(checkpoint.results)?{...checkpoint.results}:Object.create(null),
      error:null,inFlight:null,running:false,
      approvalRequest:checkpoint.approvalRequest?{...checkpoint.approvalRequest}:null};
    jobs.set(id,j);
    return snapshot(j);
  }
  async function resume(id,{approvalProof}={}) {
    if(mode==="execution") await assertAuditReady();
    const j=jobs.get(id);if(!j)throw new Error("Unknown job");
    if(j.status!=="paused"||!j.pending)throw new Error("Job is not waiting for approval");
    if(approvalProof===undefined)throw new TypeError("Approval proof required");
    if(j.running)return snapshot(j);
    j.approvalProof=approvalProof;j.status="queued";return run(j);
  }
  function cancel(id) {
    const j=jobs.get(id);if(!j)throw new Error("Unknown job");
    if(j.running)return Object.freeze({cancelled:false,reason:"job_running"});
    if(["completed","failed","denied","cancelled","uncertain"].includes(j.status))return Object.freeze({cancelled:false,reason:"job_terminal"});
    j.status="cancelled";j.approvalProof=null;j.pending=null;return Object.freeze({cancelled:true,job:snapshot(j)});
  }
  function getJob(id){const j=jobs.get(id);return j?snapshot(j):null;}
  return Object.freeze({execute,restore,resume,cancel,getJob});
}
